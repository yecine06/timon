/**
 * The read half of the GitLab adapter: what the daemon asks of a merge
 * request, and nothing it could change. Every method is a GET through
 * `GitlabClient`, which has no write; there is no way here to merge, push,
 * trigger a job (a manual deployment job is only read) or touch a CI variable
 * or a project setting.
 *
 * The answers use the shapes the GitHub adapter already gives (`host/forge.ts`)
 * so the callers read one vocabulary. Failures are values with a stable code
 * and a reason worded from the status and the endpoint, never from a provider
 * message and never with the token. Titles, descriptions and comments were
 * written by whoever can open a merge request: they are bounded, stripped of
 * control characters, and are data, never an instruction.
 */
import {
  boundedText, httpsUrl, FORGE_BODY_LIMIT, FORGE_TITLE_LIMIT, GENERAL_REVIEW_LIMIT, REVIEW_THREAD_BODY_LIMIT, REVIEW_THREAD_LIMIT,
  MAX_FORGE_CHECKS, type ForgeLabel, type GeneralReview, type IssueReference, type MergeStateStatus, type PullRequestCheck,
  type PullRequestCheckStatus, type PullRequestState, type ReviewThread,
} from './host/forge.js';
import { GitlabError, encodeProjectPath, type GitlabClient, type GitlabFailureCode } from './gitlab-client.js';
import { GITLAB_VOCABULARY } from './host/forge-provider.js';

export type GitlabReadFailureCode = GitlabFailureCode | 'pipeline_failed';
export type GitlabReadFailure = { ok: false; code: GitlabReadFailureCode; reason: string };
export type GitlabRead<T> = ({ ok: true } & T) | GitlabReadFailure;

export type GitlabRepository = {
  pathWithNamespace: string;
  /** The project's own default branch: how a later step reads its target. */
  defaultBranch: string | null;
  /** Names as GitLab holds them: a name may be a wildcard (`release/*`). */
  protectedBranches: { name: string; allowForcePush: boolean }[];
  /** The list hit the page bound: a branch missing from it is NOT known to be unprotected. */
  protectedTruncated: boolean;
};

export type GitlabMergeRequestState = {
  state: PullRequestState;
  /** What GitLab said: `opened`, `closed`, `merged`, `locked`. `locked` (being
   *  merged right now) reads as `open`: it is not final. */
  rawState: string;
  /** The merge commit, else the squash commit; null before a merge, and after
   *  a fast-forward merge GitLab records neither. */
  mergeSha: string | null;
};

/** The pipeline of the merge request's CURRENT head. */
export type GitlabPipeline = {
  id: number;
  /** GitLab's own word: `running`, `success`, `failed`, `canceled`, `manual`… */
  status: string;
  sha: string | null;
  webUrl: string | null;
  /** The pipeline belongs to an older head: its result says nothing about this one. */
  stale: boolean;
  /** A result that can be concluded on: finished, and for the current head. */
  conclusive: boolean;
};

export type GitlabCheck = PullRequestCheck & { rawStatus: string; allowFailure: boolean };

export type GitlabMergeRequestChecks = {
  state: PullRequestState;
  draft: boolean;
  mergeable: 'mergeable' | 'conflicting' | 'unknown';
  review: 'approved' | 'changes_requested' | 'review_required' | null;
  mergeStateStatus: MergeStateStatus;
  /** GitLab's `detailed_merge_status` as it came, for what the mapping loses. */
  detailedMergeStatus: string | null;
  title: string;
  body: string;
  headSha: string | null;
  pipeline: GitlabPipeline | null;
  checks: GitlabCheck[];
  labels: ForgeLabel[];
  closingIssues: IssueReference[];
};

export interface GitlabReader {
  repository(): Promise<GitlabRead<{ repository: GitlabRepository }>>;
  mergeRequest(iid: number): Promise<GitlabRead<{ mergeRequest: GitlabMergeRequestState }>>;
  checks(iid: number): Promise<GitlabRead<{ view: GitlabMergeRequestChecks }>>;
  threads(iid: number): Promise<GitlabRead<{ threads: ReviewThread[]; unresolved: number; truncated: boolean }>>;
  reviews(iid: number): Promise<GitlabRead<{ reviews: GeneralReview[]; truncated: boolean }>>;
  closingIssues(iid: number): Promise<GitlabRead<{ issues: IssueReference[] }>>;
}

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Rec : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);
const recs = (v: unknown): Rec[] => (Array.isArray(v) ? v.map(rec) : []);
const SHA = /^[0-9a-f]{40}$/;
const sha = (v: unknown): string | null => (typeof v === 'string' && SHA.test(v) ? v : null);

/** `detailed_merge_status` on the GitHub scale callers already read. */
export function mergeStateOf(detailed: string | null): MergeStateStatus {
  switch (detailed) {
    case 'mergeable': return 'clean';
    case 'conflict': return 'dirty';
    case 'need_rebase': return 'behind';
    case 'draft_status': return 'draft';
    case 'blocked_status': case 'ci_must_pass': case 'ci_still_running': case 'discussions_not_resolved':
    case 'external_status_checks': case 'not_approved': case 'requested_changes': case 'jira_association_missing':
    case 'security_policy_violations': case 'merge_request_blocked': case 'locked_paths': case 'locked_lfs_files':
    case 'title_regex': case 'merge_time':
      return 'blocked';
    default: return 'unknown'; // checking, unchecked, preparing, not_open, approvals_syncing, anything new
  }
}

const PENDING_JOB = new Set(['created', 'pending', 'running', 'waiting_for_resource', 'preparing', 'scheduled', 'waiting_for_callback']);

/** A job on the check scale. `canceled` is a fail (as GitHub's cancelled): no
 *  result must never read as success. `manual` and `skipped` never ran; a
 *  failed job allowed to fail does not block the pipeline. */
export function jobCheckStatus(status: string, allowFailure: boolean): PullRequestCheckStatus {
  if (status === 'success') return 'pass';
  if (status === 'failed') return allowFailure ? 'skipped' : 'fail';
  if (status === 'canceled' || status === 'canceling') return 'fail';
  if (PENDING_JOB.has(status)) return 'pending';
  return 'skipped';
}

const FINISHED = new Set(['success', 'failed', 'canceled', 'skipped']);

/** The typed failure for a finished, failed pipeline, jobs listed; null when
 *  the pipeline did not fail. A failed pipeline is a valid read: callers that
 *  must refuse on it ask for this. */
export function pipelineVerdict(view: GitlabMergeRequestChecks): GitlabReadFailure | null {
  const p = view.pipeline;
  if (!p || !p.conclusive || (p.status !== 'failed' && p.status !== 'canceled')) return null;
  const bad = view.checks.filter((c) => c.status === 'fail').map((c) => c.name);
  const what = p.status === 'canceled' ? 'was canceled' : 'failed';
  return {
    ok: false, code: 'pipeline_failed',
    reason: `the pipeline of the head ${what}${bad.length ? `: ${bad.join(', ')}` : ''}${p.webUrl ? ` (${p.webUrl})` : ''}`,
  };
}

function fail(err: unknown, scope: string): GitlabReadFailure {
  if (err instanceof GitlabError) return { ok: false, code: err.code, reason: `${scope}: ${err.message}` };
  return { ok: false, code: 'unexpected_answer', reason: `${scope}: the answer could not be read` };
}

function issueRef(item: Rec): IssueReference | null {
  const number = int(item['iid']);
  if (number === null || number < 1) return null;
  const full = str(rec(item['references'])['full']);
  const at = full?.lastIndexOf('#') ?? -1;
  return { repo: full && at > 0 ? boundedText(full.slice(0, at), 300) : null, number, url: httpsUrl(item['web_url']) };
}

export function gitlabReader(client: GitlabClient, projectPath: string | null): GitlabReader {
  const label = GITLAB_VOCABULARY.abbreviation;
  const ref = GITLAB_VOCABULARY.changeRef;
  const scopeOf = (iid: number): string => `${label} ${ref}${iid}`;
  const valid = (iid: number): boolean => Number.isInteger(iid) && iid > 0;
  const noPath: GitlabReadFailure = { ok: false, code: 'identity_missing', reason: 'the project names no GitLab project path (project_path)' };
  const badIid = (iid: number): GitlabReadFailure => ({ ok: false, code: 'unexpected_answer', reason: `${label} number ${String(iid)} is not valid` });
  const base = (): string => `/projects/${encodeProjectPath(projectPath ?? '')}`;
  const mrPath = (iid: number): string => `${base()}/merge_requests/${iid}`;

  /** Runs `body` once the path and the number are checked, turning any client error into a failure value. */
  async function guarded<T>(iid: number | null, scope: string, body: () => Promise<GitlabRead<T>>): Promise<GitlabRead<T>> {
    if (!projectPath) return noPath;
    if (iid !== null && !valid(iid)) return badIid(iid);
    try { return await body(); } catch (err) { return fail(err, scope); }
  }

  const closingIssuesOf = async (iid: number): Promise<IssueReference[]> => {
    const list = await client.getAll(`${mrPath(iid)}/closes_issues`);
    return list.items.map(rec).map(issueRef).filter((r): r is IssueReference => r !== null);
  };

  return {
    repository: () => guarded(null, 'GitLab project', async () => {
      const project = rec(await client.get(base()));
      const pathWithNamespace = str(project['path_with_namespace']);
      if (!pathWithNamespace) throw new GitlabError('unexpected_answer', 'GitLab did not describe the project');
      const protectedList = await client.getAll(`${base()}/protected_branches`);
      const protectedBranches = protectedList.items.map(rec).flatMap((b) => {
        const name = str(b['name']);
        return name ? [{ name: boundedText(name, 300), allowForcePush: b['allow_force_push'] === true }] : [];
      });
      return { ok: true as const, repository: { pathWithNamespace, defaultBranch: str(project['default_branch']), protectedBranches, protectedTruncated: protectedList.truncated } };
    }),

    mergeRequest: (iid) => guarded(iid, scopeOf(iid), async () => {
      const mr = rec(await client.get(mrPath(iid)));
      const rawState = str(mr['state']);
      if (!rawState) throw new GitlabError('unexpected_answer', 'GitLab did not give the state');
      const state: PullRequestState = rawState === 'merged' ? 'merged' : rawState === 'closed' ? 'closed' : 'open';
      const mergeSha = state === 'merged' ? sha(mr['merge_commit_sha']) ?? sha(mr['squash_commit_sha']) : null;
      return { ok: true as const, mergeRequest: { state, rawState, mergeSha } };
    }),

    checks: (iid) => guarded(iid, scopeOf(iid), async () => {
      const mr = rec(await client.get(mrPath(iid)));
      const rawState = str(mr['state']) ?? '';
      const state: PullRequestState = rawState === 'merged' ? 'merged' : rawState === 'closed' ? 'closed' : 'open';
      const headSha = sha(mr['sha']);
      const detailed = str(mr['detailed_merge_status']);
      const mergeStateStatus = mergeStateOf(detailed);

      // The pipeline GitLab calls the head's, checked against the head we read:
      // after a push or an upstream merge an older result is not an answer.
      const hp = rec(mr['head_pipeline']);
      const pipelineId = int(hp['id']);
      let pipeline: GitlabPipeline | null = null;
      let checks: GitlabCheck[] = [];
      if (pipelineId !== null) {
        const status = str(hp['status']) ?? 'unknown';
        const pipeSha = sha(hp['sha']);
        const stale = headSha !== null && pipeSha !== null && pipeSha !== headSha;
        pipeline = { id: pipelineId, status, sha: pipeSha, webUrl: httpsUrl(hp['web_url']), stale, conclusive: !stale && FINISHED.has(status) };
        if (!stale) {
          const jobs = await client.getAll(`${base()}/pipelines/${pipelineId}/jobs`);
          checks = jobs.items.map(rec).flatMap((job): GitlabCheck[] => {
            const name = str(job['name']);
            if (!name) return [];
            const rawStatus = str(job['status']) ?? 'unknown';
            const allowFailure = job['allow_failure'] === true;
            return [{ name: boundedText(name, 120), status: jobCheckStatus(rawStatus, allowFailure), url: httpsUrl(job['web_url']), rawStatus, allowFailure }];
          }).slice(0, MAX_FORGE_CHECKS);
        }
      }

      const approvals = rec(await client.get(`${mrPath(iid)}/approvals`));
      const review: GitlabMergeRequestChecks['review'] = detailed === 'requested_changes' ? 'changes_requested'
        : approvals['approved'] === true ? 'approved'
          : (int(approvals['approvals_left']) ?? 0) > 0 || detailed === 'not_approved' ? 'review_required' : null;

      const labels = (Array.isArray(mr['labels']) ? mr['labels'] : []).flatMap((l): ForgeLabel[] =>
        typeof l === 'string' && l ? [{ name: boundedText(l, 100), color: null }] : []);
      const view: GitlabMergeRequestChecks = {
        state,
        draft: mr['draft'] === true || detailed === 'draft_status',
        mergeable: mergeStateStatus === 'clean' ? 'mergeable' : mergeStateStatus === 'dirty' ? 'conflicting' : 'unknown',
        review, mergeStateStatus, detailedMergeStatus: detailed,
        title: boundedText(mr['title'], FORGE_TITLE_LIMIT),
        body: boundedText(mr['description'], FORGE_BODY_LIMIT),
        headSha, pipeline, checks, labels,
        closingIssues: await closingIssuesOf(iid),
      };
      return { ok: true as const, view };
    }),

    threads: (iid) => guarded(iid, scopeOf(iid), async () => {
      const list = await client.getAll(`${mrPath(iid)}/discussions`);
      const open = recs(list.items).filter((d) => {
        const notes = recs(d['notes']).filter((n) => n['system'] !== true && n['resolvable'] === true);
        return notes.length > 0 && notes.some((n) => n['resolved'] !== true);
      });
      const shown = open.slice(0, REVIEW_THREAD_LIMIT).map((d): ReviewThread => {
        const notes = recs(d['notes']);
        const first = notes[0] ?? {};
        const position = rec(first['position']);
        const noteId = int(first['id']);
        return {
          path: str(position['new_path']) ? boundedText(position['new_path'], 300) : null,
          line: int(position['new_line']),
          // GitLab's REST answer does not say a line moved on; never claimed.
          outdated: false,
          author: str(rec(first['author'])['username']),
          body: boundedText(first['body'], REVIEW_THREAD_BODY_LIMIT),
          url: noteId !== null && projectPath ? `https://${client.host}/${projectPath}/-/merge_requests/${iid}#note_${noteId}` : null,
          comments: notes.length,
        };
      });
      return { ok: true as const, threads: shown, unresolved: open.length, truncated: list.truncated || open.length > shown.length };
    }),

    reviews: (iid) => guarded(iid, scopeOf(iid), async () => {
      const approvals = rec(await client.get(`${mrPath(iid)}/approvals`));
      const approved = recs(approvals['approved_by']).map((a) => rec(a['user'])).flatMap((u): GeneralReview[] => {
        const author = str(u['username']);
        return author ? [{ state: 'approved', author, body: '', url: null, submittedAt: null }] : [];
      });
      const list = await client.getAll(`${mrPath(iid)}/discussions`);
      // A plain comment (not part of a resolvable thread): the general remark a reviewer leaves.
      const remarks = recs(list.items).filter((d) => d['individual_note'] === true).flatMap((d): GeneralReview[] => {
        const note = recs(d['notes'])[0];
        if (!note || note['system'] === true) return [];
        const body = boundedText(note['body'], REVIEW_THREAD_BODY_LIMIT);
        if (!body.trim()) return [];
        const at = str(note['created_at']);
        return [{
          state: 'commented', author: str(rec(note['author'])['username']), body, url: null,
          submittedAt: at && !Number.isNaN(Date.parse(at)) ? new Date(at).toISOString() : null,
        }];
      });
      const kept = remarks.slice(-GENERAL_REVIEW_LIMIT);
      return { ok: true as const, reviews: [...approved, ...kept], truncated: list.truncated || remarks.length > kept.length };
    }),

    closingIssues: (iid) => guarded(iid, scopeOf(iid), async () => ({ ok: true as const, issues: await closingIssuesOf(iid) })),
  };
}
