/**
 * The prompt follows the forge of the mission's project, and only that: the same
 * agent on a GitHub project and on a GitLab project is told two different things,
 * and never a word of the other forge's flow.
 */
import './test-home.js';
import '../tests/helpers/paid-license.js';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const { dbApi } = await import('./db.js');
const { buildPromptSegments, upsertAgent, loadConfig } = await import('./agent.js');
await import('../tests/helpers/claude-provider.js');
const { getBackend } = await import('./backends/index.js');
const { updateProjectIntegration } = await import('./project-integration.js');
const { upsertSkill } = await import('./skills.js');
const { putSkillAttachment } = await import('./skill-attachments.js');
const { PRODUCT_SKILLS } = await import('./skills-product.js');
const { forgeSkillContent, forgeContextOf } = await import('./forge-prompt.js');

const home = realpathSync(mkdtempSync(join(tmpdir(), 'timon-forge-prompt-')));

upsertSkill('team-flow', '---\nname: team-flow\ndescription: a flow of one team\n---\nMARKER-TEAM-FLOW\n');

function project(slug: string): string {
  dbApi.upsertProject(slug, { cwd: join(home, slug) });
  return slug;
}
const gitlab = project('forge-gitlab');
updateProjectIntegration(gitlab, {
  forge: 'gitlab', host: 'gitlab.example.com', target: 'main', secret_identity: 'GITLAB_TOKEN',
  project_path: 'group/app', mode: 'pr',
}, { home });
const github = project('forge-github');
updateProjectIntegration(github, { target: 'develop' }, { home });
const unset = project('forge-unset');

upsertAgent({
  name: 'forge-witness', system_prompt: 'Witness.',
  config: { backend: 'claude', orchestrator: true, skills: [], mcp_servers: [], memory_scope: 'NONE' },
});

function promptFor(slug: string | null): { preamble: string; skills: string } {
  const cfg = { ...loadConfig('forge-witness'), ...(slug ? { project: slug } : {}) };
  const segments = buildPromptSegments('forge-witness', cfg, getBackend('claude'));
  return {
    preamble: segments.find((s) => s.id === 'preamble')?.body ?? '',
    skills: segments.find((s) => s.id === 'skills')?.body ?? '',
  };
}

test('the same agent gets a GitLab preamble on a GitLab project and a GitHub one on a GitHub project', () => {
  const lab = promptFor(gitlab);
  const hub = promptFor(github);
  assert.notEqual(lab.preamble, hub.preamble);

  assert.match(lab.preamble, /Forge of this project: GitLab/);
  assert.match(lab.preamble, /merge request/);
  assert.match(lab.preamble, /Target branch\*\*: `main`/);
  assert.match(lab.preamble, /timon_http_call/);
  assert.match(lab.preamble, /GITLAB_TOKEN/);
  assert.match(lab.preamble, /never push to a branch GitLab\s+protects/);
  assert.match(lab.preamble, /when you cannot\s+read them, do not push/);
  const section = lab.preamble.slice(lab.preamble.indexOf('## Forge of this project: GitLab'));
  assert.doesNotMatch(section.slice(0, section.indexOf('Untrusted text')), /develop|master|production|release|ticket/i, 'no fixed branch name, no ticket rule');
  assert.match(lab.preamble, /never merge an MR/);
  assert.match(lab.preamble, /pipeline of the MR's head/);
  assert.doesNotMatch(lab.preamble, /pull request|\bPR\b|--landing pr|timon pr /i, 'no GitHub flow on a GitLab project');

  assert.match(hub.preamble, /pull request/);
  assert.match(hub.preamble, /--landing pr/);
  assert.doesNotMatch(hub.preamble, /GitLab|merge request|GITLAB|\/api\/v4|timon_http_call/i, 'no GitLab guidance on a GitHub project');
});

test('no skill is forced by the forge: only the attachments decide', () => {
  assert.doesNotMatch(promptFor(gitlab).skills, /MARKER-TEAM-FLOW/);
  assert.doesNotMatch(promptFor(github).skills, /MARKER-TEAM-FLOW/);
  putSkillAttachment({ scope: 'project', target: gitlab, skill: 'team-flow', mode: 'import', exclude: false });
  assert.match(promptFor(gitlab).skills, /MARKER-TEAM-FLOW/);
  assert.doesNotMatch(promptFor(github).skills, /MARKER-TEAM-FLOW/);
});

test('two projects of different forges stay independent, in any order', () => {
  const first = promptFor(gitlab);
  const second = promptFor(github);
  const third = promptFor(gitlab);
  assert.equal(first.preamble, third.preamble);
  assert.equal(first.skills, third.skills);
  assert.doesNotMatch(second.preamble, /GitLab/);
});

test('a project with no setting keeps the GitHub preamble, and an agent with no project is untouched', () => {
  const none = promptFor(unset);
  assert.equal(none.preamble, promptFor(github).preamble);
  assert.match(none.preamble, /pull request/);
  assert.doesNotMatch(none.preamble, /GitLab/);
  assert.doesNotMatch(none.skills, /MARKER-TEAM-FLOW/);
  const free = promptFor(null);
  assert.doesNotMatch(free.preamble, /GitLab/);
  assert.match(free.preamble, /pull request/);
});

const shipped = (id: string): string => PRODUCT_SKILLS.find((k) => k.id === id)!.content;
const PR_FLOW = /pull request|\bPRs?\b|--landing|timon pr |pr_open|pr_branch|pr_land|\bgh\b|github/i;

test('the shipped flow skills read without any GitHub flow on a GitLab project', () => {
  const lab = forgeContextOf(gitlab);
  for (const id of ['timon-task', 'timon-worktree']) {
    const text = forgeSkillContent(id, shipped(id), lab);
    assert.notEqual(text, shipped(id), `${id} is worded for GitLab`);
    assert.doesNotMatch(text, PR_FLOW, `${id} keeps no pull request vocabulary`);
    assert.match(text, /timon task done/, `${id} keeps its closing protocol`);
  }
  assert.match(forgeSkillContent('timon-task', shipped('timon-task'), lab), /merge request/);
  assert.match(forgeSkillContent('timon-task', shipped('timon-task'), lab), /### Series fallback plan/);
  assert.match(forgeSkillContent('timon-worktree', shipped('timon-worktree'), lab), /## Hard rules/);
});

test('GitHub, no setting and other skills are returned byte for byte', () => {
  for (const slug of [github, unset]) {
    for (const id of ['timon-task', 'timon-worktree', 'timon-delegate']) {
      assert.equal(forgeSkillContent(id, shipped(id), forgeContextOf(slug)), shipped(id));
    }
  }
  assert.equal(forgeSkillContent('timon-task', 'x', null), 'x');
  assert.equal(forgeSkillContent('timon-delegate', shipped('timon-delegate'), forgeContextOf(gitlab)), shipped('timon-delegate'));
});

test('the same agent gets different timon-task and timon-worktree on a GitLab and a GitHub project', () => {
  upsertSkill('timon-task', shipped('timon-task'));
  upsertSkill('timon-worktree', shipped('timon-worktree'));
  upsertSkill('git-publish', '---\nname: git-publish\ndescription: publish\n---\nMARKER-GH-PUBLISH gh repo create\n');
  putSkillAttachment({ scope: 'global', target: '', skill: 'timon-task', mode: 'import', exclude: false });
  putSkillAttachment({ scope: 'global', target: '', skill: 'timon-worktree', mode: 'import', exclude: false });
  putSkillAttachment({ scope: 'global', target: '', skill: 'git-publish', mode: 'import', exclude: false });
  const lab = promptFor(gitlab).skills;
  const hub = promptFor(github).skills;
  assert.match(lab, /# Skill: timon-task/);
  assert.match(lab, /# Skill: timon-worktree/);
  assert.doesNotMatch(lab, PR_FLOW);
  assert.match(hub, /Projects that land through a pull request/);
  assert.match(hub, /--landing pr/);
  assert.match(hub, /MARKER-GH-PUBLISH/);
  assert.doesNotMatch(hub, /merge request/);
  assert.equal(promptFor(unset).skills, hub);
});
