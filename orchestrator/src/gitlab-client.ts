/**
 * The daemon's HTTP client for GitLab (`/api/v4`), one per project.
 *
 * The token never reaches this module. It lives in the Timon vault under the
 * identity the project's setting names (`secret_identity`, like
 * `GITLAB_API_TOKEN`), and every call goes through the vault's broker, which
 * opens the value at the last moment, puts it in the `PRIVATE-TOKEN` header,
 * sends it to the project's host only (the identity's own host allow-list and
 * the setting's host must both agree) and scrubs it from whatever comes back.
 * Errors here are worded from the status and the endpoint, never from a body
 * or a provider message, and nothing about the token enters a mission's env
 * or argv: the call is made by the daemon, not by a process of a mission.
 *
 * Writes are an allow-list of three gestures, checked on the path before any
 * call: open a merge request, post a note on one, ask GitLab to rebase one.
 * Nothing else can be sent, so this module cannot merge a request (`PUT
 * .../merge` is refused by name and by the allow-list), push, change a CI
 * variable or a project setting.
 */
import { brokerHttpCallWithHeaders, BrokerDeniedError, type BrokerDeps } from './secrets/broker.js';
import { dbApi } from './db.js';
import { parseBrokerSpec, isHostAllowed } from './secrets/broker-spec.js';
import type { GitlabIntegration } from './project-integration.js';

export type GitlabFailureCode =
  | 'identity_missing' | 'identity_unusable' | 'unauthorized' | 'forbidden' | 'not_found' | 'rate_limited'
  | 'server_error' | 'transport' | 'unexpected_answer' | 'write_refused';

export class GitlabError extends Error {
  constructor(readonly code: GitlabFailureCode, message: string, readonly status: number | null = null) {
    super(message);
    this.name = 'GitlabError';
  }
}

/** The header GitLab reads a personal, project or group access token from. */
export const GITLAB_TOKEN_HEADER = 'private-token';

export type GitlabClientDeps = BrokerDeps & {
  /** Stands in for the vault lookup of the identity's spec in tests. */
  specOf?: (identity: string) => string | null;
  /** Stands in for the wait between two tries of a rate-limited call. */
  sleep?: (ms: number) => Promise<void>;
};

/** Tries after the first one when GitLab answers 429. */
export const RATE_LIMIT_RETRIES = 3;
/** Longest pause honoured between two tries, whatever `Retry-After` asks. */
export const RATE_LIMIT_MAX_WAIT_MS = 30_000;
/** Page size GitLab accepts at most. */
export const GITLAB_PAGE_SIZE = 100;
/** Pages read for one list: a bound, not a promise to read everything. */
export const GITLAB_MAX_PAGES = 10;

/** One list read to its end, or to the page bound (`truncated`). */
export type GitlabList = { items: unknown[]; truncated: boolean };

/** The pause before the next try: `Retry-After` seconds when GitLab sent a number, else 1s, 2s, 4s; never above the cap. */
export function retryDelayMs(header: string | undefined, attempt: number): number {
  const seconds = header !== undefined && /^\d{1,6}$/.test(header.trim()) ? Number(header.trim()) : null;
  const ms = seconds !== null ? seconds * 1000 : 1000 * 2 ** attempt;
  return Math.min(ms, RATE_LIMIT_MAX_WAIT_MS);
}

/** What the setting must carry for the client to exist at all. */
export type GitlabTarget = Pick<GitlabIntegration, 'host' | 'secret_identity' | 'project_path'>;

export interface GitlabClient {
  readonly host: string;
  /** GET `path` below `/api/v4`; the answer parsed as JSON. */
  get(path: string): Promise<unknown>;
  /** GET a list below `/api/v4`, `per_page=100`, following `X-Next-Page`. */
  getAll(path: string): Promise<GitlabList>;
  /** POST or PUT a JSON body on one of the allow-listed write paths; the answer parsed as JSON. */
  send(method: 'POST' | 'PUT', path: string, body: Record<string, unknown>): Promise<unknown>;
  /** The project's metadata, `default_branch` included: how a target branch is
   *  read from GitLab instead of assumed. */
  project(): Promise<{ default_branch: string | null; path_with_namespace: string }>;
}

/**
 * The only writes the client sends. A merge is not among them, on purpose:
 * the merge of a request is a person's gesture on GitLab. The path is matched
 * without its query string, and `encodeURIComponent` leaves no `/` in an id.
 */
const WRITE_PATHS: Record<'POST' | 'PUT', RegExp[]> = {
  POST: [/^\/projects\/[^/]+\/merge_requests$/, /^\/projects\/[^/]+\/merge_requests\/[1-9]\d{0,9}\/notes$/],
  PUT: [/^\/projects\/[^/]+\/merge_requests\/[1-9]\d{0,9}\/rebase$/],
};

/** `group/sub/project` as one path segment of the API (`group%2Fsub%2Fproject`). */
export function encodeProjectPath(path: string): string {
  return encodeURIComponent(path);
}

function refusal(status: number, endpoint: string): GitlabError {
  const where = `GitLab answered ${status} on ${endpoint}`;
  if (status === 401) return new GitlabError('unauthorized', `${where}: the token was refused`, status);
  if (status === 403) return new GitlabError('forbidden', `${where}: the token may not do this`, status);
  if (status === 404) return new GitlabError('not_found', `${where}: not found, or not visible to this token`, status);
  if (status === 429) return new GitlabError('rate_limited', `${where}: rate limited`, status);
  if (status >= 500) return new GitlabError('server_error', where, status);
  return new GitlabError('unexpected_answer', where, status);
}

/**
 * Why the vault identity cannot serve this setting, or null. Checked before
 * any call so the person is told which half is wrong: the identity's header
 * must be `PRIVATE-TOKEN` and its host allow-list must cover the setting's host.
 */
export function gitlabIdentityProblem(setting: GitlabTarget, specJson: string | null): string | null {
  if (!setting.secret_identity) return 'the project names no vault identity (secret_identity)';
  if (specJson === null) return `no brokered identity named ${setting.secret_identity} in the vault`;
  let spec;
  try { spec = parseBrokerSpec(specJson); } catch { return `${setting.secret_identity} has an unusable broker spec`; }
  if (spec.type !== 'http') return `${setting.secret_identity} is not an http identity`;
  if (spec.inject.name.toLowerCase() !== GITLAB_TOKEN_HEADER) {
    return `${setting.secret_identity} must inject the PRIVATE-TOKEN header`;
  }
  if (!isHostAllowed(setting.host, spec.hosts)) return `${setting.secret_identity} is not allowed to reach ${setting.host}`;
  return null;
}

function vaultSpecOf(identity: string): string | null {
  const row = dbApi.listSecrets().find((s) => s.name === identity && s.mode === 'broker');
  return row?.broker_spec ?? null;
}

/**
 * The client of a project's GitLab. `project` is the Timon slug: the vault
 * resolves the identity's grant against it, so a token granted to another
 * project is not reachable from this one.
 */
export function gitlabClient(setting: GitlabTarget, project: string | null, deps: GitlabClientDeps = {}): GitlabClient {
  const { specOf, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), ...brokerDeps } = deps;
  const identity = setting.secret_identity;
  const call = async (
    method: 'GET' | 'POST' | 'PUT', path: string, payload?: Record<string, unknown>,
  ): Promise<{ body: unknown; next: string | null }> => {
    if (!identity) throw new GitlabError('identity_missing', 'the project names no vault identity (secret_identity)');
    if (!path.startsWith('/')) throw new GitlabError('unexpected_answer', 'GitLab path must start with "/"');
    const endpoint = `/api/v4${path}`;
    if (method !== 'GET' && !WRITE_PATHS[method].some((re) => re.test(path.split('?')[0] ?? ''))) {
      throw new GitlabError('write_refused', `the client does not send ${method} on ${endpoint}`);
    }
    const problem = gitlabIdentityProblem(setting, (specOf ?? vaultSpecOf)(identity));
    if (problem) throw new GitlabError('identity_unusable', problem);
    let out;
    for (let attempt = 0; ; attempt += 1) {
      try {
        out = await brokerHttpCallWithHeaders(
          { identity, method, host: setting.host, path: endpoint, headers: { accept: 'application/json' }, ...(payload ? { body: payload } : {}) },
          { project }, brokerDeps,
        );
      } catch (err) {
        // The broker words its refusals itself and never with the value; the
        // provider's own message is not relayed.
        if (err instanceof BrokerDeniedError) throw new GitlabError('identity_unusable', `the vault refused ${identity}: ${err.code}`);
        throw new GitlabError('transport', `could not reach ${setting.host}`);
      }
      if (out.status !== 429 || attempt >= RATE_LIMIT_RETRIES) break;
      await sleep(retryDelayMs(out.headers['retry-after'], attempt));
    }
    if (out.status < 200 || out.status >= 300) throw refusal(out.status, endpoint);
    let body: unknown;
    try { body = JSON.parse(out.body); } catch {
      throw new GitlabError('unexpected_answer', `GitLab answered something that is not JSON on ${endpoint}`, out.status);
    }
    const next = out.headers['x-next-page'];
    return { body, next: next !== undefined && /^[1-9]\d{0,5}$/.test(next) ? next : null };
  };
  const getPage = (path: string) => call('GET', path);
  const get = async (path: string): Promise<unknown> => (await getPage(path)).body;
  const send = async (method: 'POST' | 'PUT', path: string, body: Record<string, unknown>): Promise<unknown> =>
    (await call(method, path, body)).body;
  const getAll = async (path: string): Promise<GitlabList> => {
    const sep = path.includes('?') ? '&' : '?';
    const items: unknown[] = [];
    let page: string | null = '1';
    for (let read = 0; page !== null && read < GITLAB_MAX_PAGES; read += 1) {
      const got = await getPage(`${path}${sep}per_page=${GITLAB_PAGE_SIZE}&page=${page}`);
      if (!Array.isArray(got.body)) throw new GitlabError('unexpected_answer', `GitLab did not answer a list on /api/v4${path}`);
      items.push(...got.body);
      page = got.next;
    }
    return { items, truncated: page !== null };
  };
  return {
    host: setting.host,
    get,
    getAll,
    send,
    async project() {
      if (!setting.project_path) throw new GitlabError('identity_missing', 'the project names no GitLab project path (project_path)');
      const body = await get(`/projects/${encodeProjectPath(setting.project_path)}`);
      const record = typeof body === 'object' && body !== null ? body as Record<string, unknown> : {};
      const branch = record['default_branch'];
      const path = record['path_with_namespace'];
      if (typeof path !== 'string') throw new GitlabError('unexpected_answer', 'GitLab did not describe the project');
      return { default_branch: typeof branch === 'string' ? branch : null, path_with_namespace: path };
    },
  };
}
