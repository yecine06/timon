import '../test-home.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalForgeCode, forgeFor, githubProvider } from './forge-provider.js';

test('GitHub is named as a provider without changing its answers', () => {
  const p = githubProvider(null, { gh: async () => ({ code: 0, stdout: '', stderr: '' }) });
  assert.equal(p.kind, 'github');
  assert.equal(p.vocabulary.abbreviation, 'PR');
  assert.equal(p.parseRepo('git@github.com:acme/app.git'), 'acme/app');
  assert.equal(p.isRepo('acme/app'), true);
  assert.equal(p.isRepo('acme'), false);
  assert.equal(typeof p.createChange, 'function');
  assert.equal(typeof p.readState, 'function');
});

test('gh_* codes are aliases of forge_*', () => {
  assert.equal(canonicalForgeCode('gh_missing'), 'forge_missing');
  assert.equal(canonicalForgeCode('gh_failed'), 'forge_failed');
  assert.equal(canonicalForgeCode('forge_failed'), 'forge_failed');
  assert.equal(canonicalForgeCode('timed_out'), 'timed_out');
});

test('forgeFor picks the provider of an integration and refuses an unknown forge', () => {
  assert.equal(forgeFor({ forge: 'github', gh_config_dir: null }).kind, 'github');
  assert.throws(() => forgeFor({ forge: 'gitlab', gh_config_dir: null }), /no provider/);
});
