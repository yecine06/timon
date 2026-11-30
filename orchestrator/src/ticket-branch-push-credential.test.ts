import './test-home.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { dbApi } from './db.js';
import { agentConfig, agentDir } from './paths.js';
import { credentialHostOf, lookupPushCredential, scrubbed } from './ticket-branch-push-credential.js';
import { pushTicketBranch } from './ticket-branch-push-service.js';

const TOKEN = 'glpat-FAKE0123456789abcdefXYZ';
const USER = 'oauth2';
const hasGit = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

/** A fake forge: demands Basic auth, records what it was shown, then echoes the credential back in its error page. */
const seen: Array<string | undefined> = [];
const server: Server = createServer((req, res) => {
  seen.push(req.headers.authorization);
  const want = `Basic ${Buffer.from(`${USER}:${TOKEN}`).toString('base64')}`;
  if (req.headers.authorization !== want) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="fake"' }).end('unauthorized');
    return;
  }
  res.writeHead(500).end(`boom, you sent ${req.headers.authorization} for ${TOKEN}`);
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const port = (server.address() as AddressInfo).port;
after(() => { server.close(); });

const workdir = mkdtempSync(join(tmpdir(), 'tbp-cred-'));
// An empty file instead of /dev/null, which does not exist on Windows.
const emptyGitConfig = join(workdir, 'empty.gitconfig');
writeFileSync(emptyGitConfig, '');
after(() => rmSync(workdir, { recursive: true, force: true }));

function setup(withIdentity: boolean, grantAgent: string | null = null) {
  const slug = `tbc-${randomUUID().slice(0, 8)}`;
  const repo = join(workdir, slug);
  mkdirSync(repo);
  const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: emptyGitConfig, GIT_CONFIG_NOSYSTEM: '1' } });
  git('init', '-q');
  git('-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  git('remote', 'add', 'origin', `http://127.0.0.1:${port}/group/repo.git`);
  dbApi.upsertProject(slug, { cwd: repo, speech: 'ticket prefixes `SELP-`.' });
  const agent = `${slug}.merge`;
  mkdirSync(agentDir(agent), { recursive: true });
  writeFileSync(agentConfig(agent), JSON.stringify({ role: 'merger', project: slug, cwd: repo }));
  const task = randomUUID();
  const mission = randomUUID();
  dbApi.createTask(task, 'merge', agent, { type: 'merge', project: slug });
  dbApi.createMission(mission, agent, 'merge');
  dbApi.assignTaskMission(task, mission);
  git('branch', `timon/task/${task}`);
  if (withIdentity) {
    const s = dbApi.createSecret({
      name: `GITLAB_${slug.replace(/-/g, "_").toUpperCase()}`, value_enc: TOKEN, mode: 'broker',
      broker_spec: JSON.stringify({ type: 'git', hosts: ['127.0.0.1'], username: USER }),
    });
    dbApi.addSecretGrant(s.id, grantAgent ? 'agent' : 'project', grantAgent ?? slug);
  }
  return { mission, task, slug };
}

// One identity covers 127.0.0.1 at a time: the tests run in sequence on a shared database.
test('git reads the project token from the vault and the forge sees it, in no argument', { skip: !hasGit }, async () => {
  seen.length = 0;
  const m = setup(true);
  const seenArgs: string[][] = [];
  const out = await pushTicketBranch({ missionId: m.mission, taskId: m.task, branch: 'SELP-1_x' }, {
    git: async (args, env) => {
      seenArgs.push(args);
      const { getHost } = await import('./host/index.js');
      return getHost().execAsync('git', args, { env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: emptyGitConfig, GIT_CONFIG_NOSYSTEM: '1' }, timeout: 60_000, windowsHide: true });
    },
  });
  assert.ok(seen.includes(`Basic ${Buffer.from(`${USER}:${TOKEN}`).toString('base64')}`), 'the forge received the Basic credential');
  assert.ok(!out.ok && out.code === 'push_failed', JSON.stringify(out));
  const everything = JSON.stringify([out, seenArgs]);
  assert.equal(everything.includes(TOKEN), false, 'the token is in no argument, no error');
  assert.equal(everything.includes(Buffer.from(`${USER}:${TOKEN}`).toString('base64')), false);
  const log = dbApi.listSecrets().flatMap((s) => dbApi.listSecretAccess(s.id)).map((l) => JSON.stringify(l)).join('');
  assert.equal(log.includes(TOKEN), false, 'the access journal holds no value');
});

test('a project without grant on the identity is refused before git touches the network', { skip: !hasGit }, async () => {
  seen.length = 0;
  const m = setup(false);
  const s = dbApi.createSecret({
    name: `GITLAB_NOGRANT_${randomUUID().slice(0, 6).toUpperCase()}`, value_enc: TOKEN, mode: 'broker',
    broker_spec: JSON.stringify({ type: 'git', hosts: ['127.0.0.1'] }),
  });
  dbApi.addSecretGrant(s.id, 'agent', 'someone.else');
  const calls: string[][] = [];
  const out = await pushTicketBranch({ missionId: m.mission, taskId: m.task, branch: 'SELP-1_x' }, {
    git: async (args) => { calls.push(args); return { code: 0, stdout: `http://127.0.0.1:${port}/g/r.git\n`, stderr: '' }; },
  });
  assert.ok(!out.ok && out.code === 'push_credential_refused');
  assert.equal(calls.some((c) => c.includes('push')), false);
  assert.equal(JSON.stringify(out).includes(TOKEN), false);
});

test('the credential is only for an http(s) remote and only for its own host', () => {
  assert.equal(credentialHostOf('https://gitlab.selp.fr/g/r.git'), 'gitlab.selp.fr');
  assert.equal(credentialHostOf('https://gitlab.selp.fr:8443/g/r.git'), 'gitlab.selp.fr:8443');
  assert.equal(credentialHostOf('git@gitlab.selp.fr:g/r.git'), null);
  assert.equal(credentialHostOf('/srv/repo.git'), null);
  assert.equal(credentialHostOf('https://gitlab.selp.fr\\@evil.example/x'), null);
});

test('an unknown host is no error, a refused value never reaches git, scrub drops every shape of it', () => {
  const none = lookupPushCredential('https://nobody.example/x.git', {}, () => { throw new Error('boom'); });
  assert.equal(none.kind, 'refused'); // an unexpected failure is refused, with a fixed message
  assert.equal(JSON.stringify(none).includes('boom'), false);
  const multi = lookupPushCredential('https://h.example/x.git', {}, () => ({ username: 'u', password: 'a\nb' }));
  assert.equal(multi.kind, 'refused');
  const cred = { username: USER, password: TOKEN };
  const text = `fatal: ${TOKEN} / ${Buffer.from(`${USER}:${TOKEN}`).toString('base64')}`;
  assert.equal(scrubbed(text, cred).includes(TOKEN), false);
  assert.equal(scrubbed(text, cred).includes(Buffer.from(`${USER}:${TOKEN}`).toString('base64')), false);
});
