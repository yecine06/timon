import './test-home.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dbApi } from './db.js';
import { forgeAdapterFor } from './forge-adapter.js';
import { gitlabClient, GitlabError, gitlabIdentityProblem } from './gitlab-client.js';
import { forgeVocabulary, mrLabel, changeLabel } from './host/forge-provider.js';
import { parseStoredIntegration } from './project-integration.js';

const VALUE = 'glpat-a_long_enough_token_value';
const spec = (hosts: string[], header = 'PRIVATE-TOKEN') => JSON.stringify({
  type: 'http', hosts, inject: { kind: 'header', name: header, template: '{{value}}' },
});

function identity(name: string, opts: { hosts?: string[]; header?: string; project?: string } = {}): void {
  const secret = dbApi.createSecret({
    name, value_enc: `enc:1:iv:tag:${name}`, mode: 'broker', broker_spec: spec(opts.hosts ?? ['gitlab.selp.fr'], opts.header),
  });
  dbApi.addSecretGrant(secret.id, opts.project ? 'project' : 'global', opts.project ?? null);
}

const setting = { host: 'gitlab.selp.fr', secret_identity: 'GITLAB_API_TOKEN', project_path: 'it/infra/app' };
const deps = (fetchImpl: typeof fetch) => ({ openValue: () => VALUE, fetchImpl });

test('the token is put in PRIVATE-TOKEN by the daemon and goes to the setting host only', async () => {
  identity('GITLAB_API_TOKEN');
  let seen: { url: string; token: string | null } | null = null;
  const client = gitlabClient(setting, 'selp-app', deps(async (url, init) => {
    seen = { url: String(url), token: new Headers(init?.headers).get('private-token') };
    return new Response(JSON.stringify({ default_branch: 'develop', path_with_namespace: 'it/infra/app', echo: VALUE }), { status: 200 });
  }));
  const project = await client.project();
  assert.equal(seen!.url, 'https://gitlab.selp.fr/api/v4/projects/it%2Finfra%2Fapp');
  assert.equal(seen!.token, VALUE);
  assert.deepEqual(project, { default_branch: 'develop', path_with_namespace: 'it/infra/app' });
  assert.equal(JSON.stringify(await client.get('/projects/it%2Finfra%2Fapp')).includes(VALUE), false);
});

test('errors name the status and the endpoint, never the token or the provider message', async () => {
  identity('GITLAB_ERR');
  const client = gitlabClient({ ...setting, secret_identity: 'GITLAB_ERR' }, null, deps(async () => new Response(`bad ${VALUE}`, { status: 401 })));
  await assert.rejects(client.get('/user'), (err: unknown) => {
    assert.ok(err instanceof GitlabError);
    assert.equal(err.code, 'unauthorized');
    assert.equal(err.message.includes(VALUE), false);
    assert.equal(err.message.includes('bad'), false);
    return true;
  });
  const down = gitlabClient({ ...setting, secret_identity: 'GITLAB_ERR' }, null, deps(async () => { throw new Error(`boom ${VALUE}`); }));
  await assert.rejects(down.get('/user'), (err: unknown) => err instanceof GitlabError && !err.message.includes(VALUE) && !err.message.includes('boom'));
});

test('an identity that injects another header, or is limited to another host, is refused before any call', async () => {
  identity('GITLAB_BEARER', { header: 'Authorization' });
  identity('GITLAB_ELSEWHERE', { hosts: ['other.example.com'] });
  let called = false;
  const fetchImpl: typeof fetch = async () => { called = true; return new Response('{}'); };
  for (const name of ['GITLAB_BEARER', 'GITLAB_ELSEWHERE', 'GITLAB_UNKNOWN']) {
    const client = gitlabClient({ ...setting, secret_identity: name }, null, deps(fetchImpl));
    await assert.rejects(client.get('/user'), (err: unknown) => err instanceof GitlabError && err.code === 'identity_unusable');
  }
  assert.equal(called, false);
  assert.equal(gitlabIdentityProblem({ ...setting, secret_identity: null }, null), 'the project names no vault identity (secret_identity)');
});

test('a token granted to one project is out of reach of another', async () => {
  identity('GITLAB_SCOPED', { project: 'selp-app' });
  const fetchImpl: typeof fetch = async () => new Response('{}');
  const mine = gitlabClient({ ...setting, secret_identity: 'GITLAB_SCOPED' }, 'selp-app', deps(fetchImpl));
  const other = gitlabClient({ ...setting, secret_identity: 'GITLAB_SCOPED' }, 'timon', deps(fetchImpl));
  assert.deepEqual(await mine.get('/user'), {});
  await assert.rejects(other.get('/user'), (err: unknown) => err instanceof GitlabError && err.code === 'identity_unusable');
});

test('two projects, one per forge, resolve their own adapter side by side', () => {
  const gitlab = parseStoredIntegration(JSON.stringify({
    mode: 'pr', remote: 'origin', target: 'develop', forge: 'gitlab', host: 'gitlab.selp.fr',
    project_path: 'it/infra/app', secret_identity: 'GITLAB_API_TOKEN', branch_prefix: '',
  })).integration;
  const github = parseStoredIntegration(JSON.stringify({
    mode: 'pr', remote: 'origin', target: 'main', forge: 'github', account: 'ai-bot', gh_config_dir: null, branch_prefix: 'feat/',
  })).integration;
  const a = forgeAdapterFor(gitlab, 'selp-app');
  const b = forgeAdapterFor(github, 'timon', { runners: { gh: async () => ({ code: 0, stdout: '', stderr: '' }) } });
  assert.equal(a.forge, 'gitlab');
  assert.equal(b.forge, 'github');
  assert.equal(a.forge === 'gitlab' && a.client.host, 'gitlab.selp.fr');
  assert.equal(b.forge === 'github' && b.provider.kind, 'github');
  assert.equal(a.vocabulary.abbreviation, 'MR');
  assert.equal(b.vocabulary.abbreviation, 'PR');
});

test('the vocabulary says MR on GitLab and PR on GitHub', () => {
  assert.equal(mrLabel('gitlab'), 'MR');
  assert.equal(mrLabel('github'), 'PR');
  assert.equal(changeLabel('gitlab'), 'merge request');
  assert.equal(changeLabel('github'), 'pull request');
  assert.equal(forgeVocabulary('gitlab').changeRef, '!');
});
