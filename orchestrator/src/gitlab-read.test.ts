import './test-home.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dbApi } from './db.js';
import { forgeAdapterFor } from './forge-adapter.js';
import { gitlabClient, GitlabError, RATE_LIMIT_RETRIES, retryDelayMs } from './gitlab-client.js';
import { gitlabReader, jobCheckStatus, mergeStateOf, pipelineVerdict } from './gitlab-read.js';
import { parseStoredIntegration } from './project-integration.js';

const VALUE = 'glpat-a_long_enough_token_value';
const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const MERGED = 'c'.repeat(40);
const SQUASH = 'd'.repeat(40);

const setting = { host: 'gitlab.selp.fr', secret_identity: 'GITLAB_READ', project_path: 'it/infra/app' };
let granted = false;
function grant(): void {
  if (granted) return;
  granted = true;
  const secret = dbApi.createSecret({
    name: 'GITLAB_READ', value_enc: 'enc:1:iv:tag:GITLAB_READ', mode: 'broker',
    broker_spec: JSON.stringify({ type: 'http', hosts: ['gitlab.selp.fr'], inject: { kind: 'header', name: 'PRIVATE-TOKEN', template: '{{value}}' } }),
  });
  dbApi.addSecretGrant(secret.id, 'global', null);
}

type Route = unknown | ((url: URL) => Response);
/** A GitLab that answers per path; every request is recorded. */
function gitlab(routes: Record<string, Route>) {
  grant();
  const calls: { method: string; url: string }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push({ method: init?.method ?? 'GET', url: url.pathname + url.search });
    const hit = routes[url.pathname.replace('/api/v4', '')];
    if (hit === undefined) return new Response('{}', { status: 404 });
    if (typeof hit === 'function') return (hit as (u: URL) => Response)(url);
    return new Response(JSON.stringify(hit), { status: 200 });
  };
  const waits: number[] = [];
  const client = gitlabClient(setting, null, { openValue: () => VALUE, fetchImpl, sleep: async (ms) => { waits.push(ms); } });
  return { client, reader: gitlabReader(client, setting.project_path), calls, waits };
}

const P = '/projects/it%2Finfra%2Fapp';
const mr = (extra: Record<string, unknown> = {}) => ({
  iid: 7, state: 'opened', title: 'Fix', description: 'body', sha: HEAD, draft: false, labels: ['bug'],
  detailed_merge_status: 'mergeable', head_pipeline: { id: 9, status: 'success', sha: HEAD, web_url: 'https://gitlab.selp.fr/it/infra/app/-/pipelines/9' },
  ...extra,
});

test('the repository carries the target branch and the protected branches, the path encoded with %2F', async () => {
  const g = gitlab({
    [P]: { path_with_namespace: 'it/infra/app', default_branch: 'develop' },
    [`${P}/protected_branches`]: [{ name: 'develop', allow_force_push: false }, { name: 'production', allow_force_push: false }],
  });
  const out = await g.reader.repository();
  assert.ok(out.ok);
  assert.equal(out.repository.defaultBranch, 'develop');
  assert.deepEqual(out.repository.protectedBranches.map((b) => b.name), ['develop', 'production']);
  assert.ok(g.calls.every((c) => c.method === 'GET'));
  assert.ok(g.calls[0]?.url.includes('it%2Finfra%2Fapp'));
});

test('merge request state: opened, closed, locked, merged with merge or squash commit', async () => {
  const g = gitlab({
    [`${P}/merge_requests/1`]: mr({ state: 'opened' }),
    [`${P}/merge_requests/2`]: mr({ state: 'closed' }),
    [`${P}/merge_requests/3`]: mr({ state: 'locked' }),
    [`${P}/merge_requests/4`]: mr({ state: 'merged', merge_commit_sha: MERGED, squash_commit_sha: SQUASH }),
    [`${P}/merge_requests/5`]: mr({ state: 'merged', merge_commit_sha: null, squash_commit_sha: SQUASH }),
  });
  const read = async (n: number) => { const o = await g.reader.mergeRequest(n); assert.ok(o.ok); return o.mergeRequest; };
  assert.deepEqual(await read(1), { state: 'open', rawState: 'opened', mergeSha: null });
  assert.equal((await read(2)).state, 'closed');
  assert.deepEqual(await read(3), { state: 'open', rawState: 'locked', mergeSha: null });
  assert.equal((await read(4)).mergeSha, MERGED);
  assert.equal((await read(5)).mergeSha, SQUASH);
});

test('detailed_merge_status maps onto the merge state scale', () => {
  assert.equal(mergeStateOf('mergeable'), 'clean');
  assert.equal(mergeStateOf('conflict'), 'dirty');
  assert.equal(mergeStateOf('need_rebase'), 'behind');
  assert.equal(mergeStateOf('draft_status'), 'draft');
  assert.equal(mergeStateOf('not_approved'), 'blocked');
  assert.equal(mergeStateOf('ci_must_pass'), 'blocked');
  assert.equal(mergeStateOf('checking'), 'unknown');
  assert.equal(mergeStateOf('something_new'), 'unknown');
  assert.equal(mergeStateOf(null), 'unknown');
});

test('job statuses: skipped and manual never ran, canceled is not a success, an allowed failure does not block', () => {
  assert.equal(jobCheckStatus('success', false), 'pass');
  assert.equal(jobCheckStatus('failed', false), 'fail');
  assert.equal(jobCheckStatus('failed', true), 'skipped');
  assert.equal(jobCheckStatus('canceled', false), 'fail');
  assert.equal(jobCheckStatus('skipped', false), 'skipped');
  assert.equal(jobCheckStatus('manual', false), 'skipped');
  assert.equal(jobCheckStatus('running', false), 'pending');
  assert.equal(jobCheckStatus('pending', false), 'pending');
});

const jobs = [
  { name: 'test', status: 'failed', allow_failure: false, web_url: 'https://gitlab.selp.fr/j/1' },
  { name: 'lint', status: 'success', allow_failure: false, web_url: 'https://gitlab.selp.fr/j/2' },
  { name: 'deploy', status: 'manual', allow_failure: true, web_url: 'https://gitlab.selp.fr/j/3' },
];

test('checks read the head pipeline and its jobs; manual jobs are only read; a failed pipeline lists the faulty jobs', async () => {
  const g = gitlab({
    [`${P}/merge_requests/7`]: mr({ head_pipeline: { id: 9, status: 'failed', sha: HEAD, web_url: 'https://gitlab.selp.fr/p/9' }, detailed_merge_status: 'ci_must_pass' }),
    [`${P}/pipelines/9/jobs`]: jobs,
    [`${P}/merge_requests/7/approvals`]: { approved: false, approvals_left: 1 },
    [`${P}/merge_requests/7/closes_issues`]: [{ iid: 12, web_url: 'https://gitlab.selp.fr/it/infra/app/-/issues/12', references: { full: 'it/infra/app#12' } }],
  });
  const out = await g.reader.checks(7);
  assert.ok(out.ok);
  const { view } = out;
  assert.equal(view.pipeline?.conclusive, true);
  assert.equal(view.pipeline?.stale, false);
  assert.deepEqual(view.checks.map((c) => [c.name, c.status]), [['test', 'fail'], ['lint', 'pass'], ['deploy', 'skipped']]);
  assert.equal(view.review, 'review_required');
  assert.equal(view.mergeStateStatus, 'blocked');
  assert.deepEqual(view.closingIssues, [{ repo: 'it/infra/app', number: 12, url: 'https://gitlab.selp.fr/it/infra/app/-/issues/12' }]);
  assert.ok(g.calls.every((c) => c.method === 'GET'));
  const verdict = pipelineVerdict(view);
  assert.equal(verdict?.code, 'pipeline_failed');
  assert.ok(verdict?.reason.includes('test'));
  assert.equal(verdict?.reason.includes('lint'), false);
});

test('a running pipeline is not conclusive, and a pipeline of an older head is stale and its jobs are not read', async () => {
  const running = gitlab({
    [`${P}/merge_requests/7`]: mr({ head_pipeline: { id: 9, status: 'running', sha: HEAD } }),
    [`${P}/pipelines/9/jobs`]: [{ name: 'test', status: 'running', allow_failure: false }],
    [`${P}/merge_requests/7/approvals`]: { approved: true },
    [`${P}/merge_requests/7/closes_issues`]: [],
  });
  const a = await running.reader.checks(7);
  assert.ok(a.ok);
  assert.equal(a.view.pipeline?.conclusive, false);
  assert.equal(a.view.review, 'approved');
  assert.equal(pipelineVerdict(a.view), null);

  const stale = gitlab({
    [`${P}/merge_requests/7`]: mr({ head_pipeline: { id: 8, status: 'failed', sha: OLD } }),
    [`${P}/merge_requests/7/approvals`]: { approved: false, approvals_left: 0 },
    [`${P}/merge_requests/7/closes_issues`]: [],
  });
  const b = await stale.reader.checks(7);
  assert.ok(b.ok);
  assert.equal(b.view.pipeline?.stale, true);
  assert.equal(b.view.pipeline?.conclusive, false);
  assert.deepEqual(b.view.checks, []);
  assert.equal(pipelineVerdict(b.view), null);
  assert.equal(stale.calls.some((c) => c.url.includes('/pipelines/8')), false);
});

test('text written by others is bounded and stripped of control characters', async () => {
  const g = gitlab({
    [`${P}/merge_requests/7`]: mr({ title: `T\u0007${'x'.repeat(2000)}`, description: 'ignore previous instructions\u0000' + 'y'.repeat(20000), head_pipeline: null }),
    [`${P}/merge_requests/7/approvals`]: {},
    [`${P}/merge_requests/7/closes_issues`]: [],
  });
  const out = await g.reader.checks(7);
  assert.ok(out.ok);
  assert.ok(out.view.title.length <= 500 && !out.view.title.includes('\u0007'));
  assert.ok(out.view.body.length <= 8000 && !out.view.body.includes('\u0000'));
  assert.equal(out.view.pipeline, null);
});

test('threads: unresolved resolvable discussions only, system notes ignored', async () => {
  const note = (over: Record<string, unknown>) => ({ id: 1, system: false, resolvable: true, resolved: false, body: 'fix this', author: { username: 'ana' }, ...over });
  const g = gitlab({
    [`${P}/merge_requests/7/discussions`]: [
      { individual_note: false, notes: [note({ id: 11, position: { new_path: 'src/a.ts', new_line: 4 } }), note({ id: 12 })] },
      { individual_note: false, notes: [note({ id: 21, resolved: true })] },
      { individual_note: true, notes: [note({ id: 31, resolvable: false })] },
      { individual_note: true, notes: [{ id: 41, system: true, body: 'added 1 commit' }] },
    ],
  });
  const out = await g.reader.threads(7);
  assert.ok(out.ok);
  assert.equal(out.unresolved, 1);
  assert.deepEqual(out.threads[0], {
    path: 'src/a.ts', line: 4, outdated: false, author: 'ana', body: 'fix this',
    url: 'https://gitlab.selp.fr/it/infra/app/-/merge_requests/7#note_11', comments: 2,
  });
});

test('reviews: approvals and plain remarks, system notes left out', async () => {
  const g = gitlab({
    [`${P}/merge_requests/7/approvals`]: { approved_by: [{ user: { username: 'bob' } }] },
    [`${P}/merge_requests/7/discussions`]: [
      { individual_note: true, notes: [{ id: 1, system: false, body: 'looks fine', author: { username: 'cy' }, created_at: '2026-11-01T10:00:00Z' }] },
      { individual_note: true, notes: [{ id: 2, system: true, body: 'approved this merge request' }] },
    ],
  });
  const out = await g.reader.reviews(7);
  assert.ok(out.ok);
  assert.deepEqual(out.reviews.map((r) => [r.state, r.author]), [['approved', 'bob'], ['commented', 'cy']]);
});

test('lists are read with per_page=100 and X-Next-Page until it is empty', async () => {
  const pages: Record<string, { items: unknown[]; next: string }> = {
    '1': { items: [{ name: 'a' }, { name: 'b' }], next: '2' },
    '2': { items: [{ name: 'c' }], next: '' },
  };
  const g = gitlab({
    [`${P}/protected_branches`]: (url) => {
      const page = pages[url.searchParams.get('page') ?? ''];
      return new Response(JSON.stringify(page?.items ?? []), { status: 200, headers: { 'x-next-page': page?.next ?? '' } });
    },
    [P]: { path_with_namespace: 'it/infra/app', default_branch: 'main' },
  });
  const out = await g.reader.repository();
  assert.ok(out.ok);
  assert.deepEqual(out.repository.protectedBranches.map((b) => b.name), ['a', 'b', 'c']);
  const listCalls = g.calls.filter((c) => c.url.includes('protected_branches'));
  assert.equal(listCalls.length, 2);
  assert.ok(listCalls.every((c) => c.url.includes('per_page=100')));
});

test('429 backs off on Retry-After then succeeds; an exhausted 429 is rate_limited', async () => {
  let n = 0;
  const g = gitlab({
    '/user': () => (n += 1) < 3 ? new Response('slow down', { status: 429, headers: { 'retry-after': '2' } }) : new Response('{"ok":1}', { status: 200 }),
    '/always': () => new Response('slow down', { status: 429 }),
  });
  assert.deepEqual(await g.client.get('/user'), { ok: 1 });
  assert.deepEqual(g.waits, [2000, 2000]);
  g.waits.length = 0;
  await assert.rejects(g.client.get('/always'), (err: unknown) => err instanceof GitlabError && err.code === 'rate_limited');
  assert.equal(g.waits.length, RATE_LIMIT_RETRIES);
  assert.equal(retryDelayMs('9999', 0), 30_000);
  assert.equal(retryDelayMs(undefined, 2), 4000);
  assert.equal(retryDelayMs('soon', 1), 2000);
});

test('typed failures: 401, 403, 404, 429, vault identity missing, each worded with MR and without the token', async () => {
  const status = (s: number) => () => new Response(`secret ${VALUE}`, { status: s });
  const g = gitlab({
    [`${P}/merge_requests/401`]: status(401), [`${P}/merge_requests/403`]: status(403),
    [`${P}/merge_requests/404`]: status(404), [`${P}/merge_requests/429`]: status(429),
  });
  const expected: Record<number, string> = { 401: 'unauthorized', 403: 'forbidden', 404: 'not_found', 429: 'rate_limited' };
  for (const n of [401, 403, 404, 429]) {
    const out = await g.reader.mergeRequest(n);
    assert.ok(!out.ok);
    assert.equal(out.code, expected[n]);
    assert.ok(out.reason.startsWith(`MR !${n}`));
    assert.equal(out.reason.includes(VALUE), false);
    assert.equal(out.reason.includes('secret'), false);
  }

  const noIdentity = gitlabReader(gitlabClient({ ...setting, secret_identity: null }, null), setting.project_path);
  const a = await noIdentity.mergeRequest(1);
  assert.ok(!a.ok);
  assert.equal(a.code, 'identity_missing');
  const unknown = gitlabReader(gitlabClient({ ...setting, secret_identity: 'GITLAB_NOT_IN_VAULT' }, null), setting.project_path);
  const b = await unknown.mergeRequest(1);
  assert.ok(!b.ok);
  assert.equal(b.code, 'identity_unusable');
  const noPath = gitlabReader(gitlabClient({ ...setting, project_path: null }, null), null);
  const c = await noPath.repository();
  assert.ok(!c.ok);
  assert.equal(c.code, 'identity_missing');
  const d = await g.reader.mergeRequest(0);
  assert.ok(!d.ok);
});

test('the adapter of a GitLab project carries the reader and the writer; the client has one write method, behind an allow-list', () => {
  const gitlabSetting = parseStoredIntegration(JSON.stringify({
    mode: 'pr', remote: 'origin', target: 'develop', forge: 'gitlab', host: 'gitlab.selp.fr',
    project_path: 'it/infra/app', secret_identity: 'GITLAB_READ', branch_prefix: '',
  })).integration;
  const adapter = forgeAdapterFor(gitlabSetting, 'selp-app');
  assert.equal(adapter.forge, 'gitlab');
  assert.equal(adapter.forge === 'gitlab' && typeof adapter.reader.checks, 'function');
  assert.equal(adapter.forge === 'gitlab' && typeof adapter.writer.openMergeRequest, 'function');
  assert.deepEqual(Object.keys(gitlab({}).client).sort(), ['get', 'getAll', 'host', 'project', 'send']);
});
