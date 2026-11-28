/**
 * The write half of the GitLab adapter, and its guard rails.
 *
 * What it can do: open a merge request (once), post a comment (once per
 * marker), push a branch, and, only when asked in so many words, have GitLab
 * rebase a branch. What it cannot do, by construction: merge. There is no
 * merge method on `GitlabWriter`, and the client it sits on refuses every
 * write path outside three (`gitlab-client.ts`). A merge is a person's gesture
 * on GitLab; the poller only notices one a person made (`reader.mergeRequest`).
 *
 * Pushes. A branch is pushed only after the project's protected branches were
 * read, and the read fails closed: a list that cannot be read (a token under
 * Maintainer gets 403 or 404 there), or that was cut at the page bound, means
 * the push is refused with that reason, never "no protected branch". The
 * default branch is refused too. The push itself goes through `GitTransport`,
 * whose arguments pass `assertNoForce`: never forced.
 *
 * Rebase. GitLab's rebase is asynchronous and rewrites the branch's history,
 * so it is off unless the caller opts in, is refused on a protected branch,
 * and is refused on a fork's branch (its protections are not readable from
 * here). The ordinary update is a merge of the target into the source, made
 * by the caller in a worktree and pushed with `pushBranch`.
 *
 * Whatever a merge request, a comment or an existing note says was written by
 * someone else: it is bounded and stripped of control characters, and never
 * becomes part of a request, a path or an instruction.
 */
import {
  assertNoForce, boundedText, plainBranch, FORGE_BODY_LIMIT, FORGE_TITLE_LIMIT, ISSUE_COMMENT_LIMIT, type GitTransport,
} from './host/forge.js';
import { GITLAB_VOCABULARY, type CanonicalForgeFailureCode } from './host/forge-provider.js';
import { GitlabError, encodeProjectPath, type GitlabClient } from './gitlab-client.js';
import type { GitlabReader } from './gitlab-read.js';

export type GitlabWriteFailureCode =
  | CanonicalForgeFailureCode
  /** The branch is protected, or is the default branch: nothing is pushed or rewritten there. */
  | 'protected_branch'
  /** The protected branches could not be read in full: refused, never assumed empty. */
  | 'protection_unreadable'
  | 'rebase_disabled'
  /** The request is not one this adapter makes (a bad name, an empty title, a fork's branch). */
  | 'refused';
export type GitlabWriteFailure = { ok: false; code: GitlabWriteFailureCode; reason: string };
export type GitlabWrite<T> = ({ ok: true } & T) | GitlabWriteFailure;

export type OpenedMergeRequest = { iid: number; url: string | null; existing: boolean };

export type OpenMergeRequestInput = {
  sourceBranch: string;
  targetBranch: string;
  title: string;
  description: string;
  draft?: boolean;
  /** The branch lives in a fork: its numeric project id. The request is
   *  opened from that project into this one, and maintainers may push to it. */
  fork?: { sourceProjectId: number };
};

export interface GitlabWriter {
  /** Resolves when `branch` may receive a push: protected branches read in full, and it is not one. */
  checkPushable(branch: string): Promise<GitlabWrite<object>>;
  /** Pushes the local `branch` to the same name, after `checkPushable`, never forced. */
  pushBranch(branch: string, transport: GitTransport, url: string): Promise<GitlabWrite<object>>;
  /** Opens the merge request; one already open for the same branches is returned, not duplicated. */
  openMergeRequest(input: OpenMergeRequestInput): Promise<GitlabWrite<{ mergeRequest: OpenedMergeRequest }>>;
  /** A plain note. With a marker, a note already holding it is returned instead of posting a second one. */
  postComment(iid: number, body: string, marker?: string): Promise<GitlabWrite<{ noteId: number; existing: boolean }>>;
  /** Asks GitLab to rebase the request's branch. Off unless `allow`: it rewrites history. */
  rebase(iid: number, allow?: boolean): Promise<GitlabWrite<object>>;
}

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Rec : {});
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null);
const MARKER = /^[A-Za-z0-9:_-]{4,80}$/;

/** Whether a protected-branch name (a literal or a `*` wildcard, as GitLab holds it) covers `branch`. */
export function protectionCovers(pattern: string, branch: string): boolean {
  if (!pattern.includes('*')) return pattern === branch;
  const re = pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${re}$`).test(branch);
}

export function gitlabWriter(client: GitlabClient, reader: GitlabReader, projectPath: string | null): GitlabWriter {
  const label = GITLAB_VOCABULARY.abbreviation;
  const fail = (code: GitlabWriteFailureCode, reason: string): GitlabWriteFailure => ({ ok: false, code, reason });
  const base = (): string => `/projects/${encodeProjectPath(projectPath ?? '')}`;
  const mrPath = (iid: number): string => `${base()}/merge_requests/${iid}`;
  const validIid = (iid: number): boolean => Number.isInteger(iid) && iid > 0;

  /** Client errors become `forge_*` codes, worded from status and endpoint, never from a provider message. */
  function failed(err: unknown, scope: string): GitlabWriteFailure {
    if (err instanceof GitlabError) {
      const code: GitlabWriteFailureCode = err.code === 'identity_missing' || err.code === 'identity_unusable' ? 'forge_missing'
        : err.code === 'unexpected_answer' ? 'unexpected_answer' : 'forge_failed';
      return fail(code, `${scope}: ${err.message}`);
    }
    return fail('unexpected_answer', `${scope}: the answer could not be read`);
  }

  async function checkPushable(branch: string): Promise<GitlabWrite<object>> {
    if (!projectPath) return fail('forge_missing', 'the project names no GitLab project path (project_path)');
    if (!plainBranch(branch)) return fail('refused', 'refusing a branch with an unusual name');
    const repo = await reader.repository();
    // Fail closed: an unreadable list is never an empty one.
    if (!repo.ok) return fail('protection_unreadable', `the protected branches of the ${label} project could not be read, so nothing is pushed: ${repo.reason}`);
    const { protectedBranches, protectedTruncated, defaultBranch } = repo.repository;
    if (protectedTruncated) return fail('protection_unreadable', 'the list of protected branches is longer than what is read, so nothing is pushed');
    if (defaultBranch !== null && branch === defaultBranch) return fail('protected_branch', `${branch} is the default branch: never pushed to`);
    if (protectedBranches.some((b) => protectionCovers(b.name, branch))) return fail('protected_branch', `${branch} is a protected branch: never pushed to`);
    return { ok: true };
  }

  return {
    checkPushable,

    async pushBranch(branch, transport, url) {
      const ok = await checkPushable(branch);
      if (!ok.ok) return ok;
      // Belt and braces: the transport builds the same arguments and checks them too.
      assertNoForce(['--', url, `refs/heads/${branch}:refs/heads/${branch}`]);
      const out = await transport.pushBranch(url, branch);
      if (out.ok) return { ok: true };
      return fail(out.code === 'timed_out' ? 'timed_out' : 'forge_failed', `the push of ${branch} was refused or failed: ${out.reason}`);
    },

    async openMergeRequest(input) {
      if (!projectPath) return fail('forge_missing', 'the project names no GitLab project path (project_path)');
      if (!plainBranch(input.sourceBranch) || !plainBranch(input.targetBranch)) return fail('refused', 'refusing a branch with an unusual name');
      const title = boundedText(input.title, FORGE_TITLE_LIMIT).trim();
      if (!title) return fail('refused', `a ${label} needs a title`);
      const fork = input.fork;
      if (fork && int(fork.sourceProjectId) === null) return fail('refused', 'the fork project id is not valid');
      const scope = `${label} ${input.sourceBranch}`;
      try {
        // Idempotent: look for an open one first, and again if GitLab says one appeared meanwhile.
        const lookup = async (): Promise<OpenedMergeRequest | null> => {
          const query = `source_branch=${encodeURIComponent(input.sourceBranch)}&target_branch=${encodeURIComponent(input.targetBranch)}&state=opened`;
          const list = await client.getAll(`${base()}/merge_requests?${query}`);
          for (const item of list.items.map(rec)) {
            // A branch of the same name in another fork is another request.
            if (fork && int(item['source_project_id']) !== fork.sourceProjectId) continue;
            const iid = int(item['iid']);
            if (iid !== null) return { iid, url: httpsOf(item['web_url']), existing: true };
          }
          return null;
        };
        const found = await lookup();
        if (found) return { ok: true, mergeRequest: found };

        const body: Rec = {
          source_branch: input.sourceBranch, target_branch: input.targetBranch,
          title: input.draft ? `Draft: ${title}` : title,
          description: boundedText(input.description, FORGE_BODY_LIMIT),
        };
        let path = `${base()}/merge_requests`;
        if (fork) {
          // The request is created in the fork's project and aimed at this one.
          const target = int(rec(await client.get(base()))['id']);
          if (target === null) return fail('unexpected_answer', `${scope}: GitLab did not give the project id`);
          path = `/projects/${fork.sourceProjectId}/merge_requests`;
          body['target_project_id'] = target;
          body['allow_collaboration'] = true;
        }
        let created: Rec;
        try {
          created = rec(await client.send('POST', path, body));
        } catch (err) {
          if (err instanceof GitlabError && err.status === 409) {
            const raced = await lookup();
            if (raced) return { ok: true, mergeRequest: raced };
          }
          throw err;
        }
        const iid = int(created['iid']);
        if (iid === null) return fail('unexpected_answer', `${scope}: GitLab did not give the ${label} number`);
        return { ok: true, mergeRequest: { iid, url: httpsOf(created['web_url']), existing: false } };
      } catch (err) {
        return failed(err, scope);
      }
    },

    async postComment(iid, body, marker) {
      if (!projectPath) return fail('forge_missing', 'the project names no GitLab project path (project_path)');
      if (!validIid(iid)) return fail('refused', `${label} number ${String(iid)} is not valid`);
      if (marker !== undefined && !MARKER.test(marker)) return fail('refused', 'the comment marker is not valid');
      let text = boundedText(body, ISSUE_COMMENT_LIMIT).trim();
      if (!text) return fail('refused', 'the comment is empty');
      const tag = marker === undefined ? null : `<!-- ${marker} -->`;
      if (tag && !text.includes(tag)) text = `${text.slice(0, ISSUE_COMMENT_LIMIT - tag.length - 2)}\n\n${tag}`;
      const scope = `${label} ${GITLAB_VOCABULARY.changeRef}${iid}`;
      try {
        if (tag) {
          const notes = await client.getAll(`${mrPath(iid)}/notes`);
          // The note's text is someone's data: only searched for the marker, never acted on.
          const hit = notes.items.map(rec).find((n) => n['system'] !== true && typeof n['body'] === 'string' && n['body'].includes(tag));
          const id = hit ? int(hit['id']) : null;
          if (id !== null) return { ok: true, noteId: id, existing: true };
        }
        const note = rec(await client.send('POST', `${mrPath(iid)}/notes`, { body: text }));
        const id = int(note['id']);
        if (id === null) return fail('unexpected_answer', `${scope}: GitLab did not give the note id`);
        return { ok: true, noteId: id, existing: false };
      } catch (err) {
        return failed(err, scope);
      }
    },

    async rebase(iid, allow = false) {
      if (!allow) return fail('rebase_disabled', 'rebasing rewrites the branch history and is off: update the branch by merging the target into it and pushing');
      if (!projectPath) return fail('forge_missing', 'the project names no GitLab project path (project_path)');
      if (!validIid(iid)) return fail('refused', `${label} number ${String(iid)} is not valid`);
      const scope = `${label} ${GITLAB_VOCABULARY.changeRef}${iid}`;
      try {
        const mr = rec(await client.get(mrPath(iid)));
        const source = typeof mr['source_branch'] === 'string' ? mr['source_branch'] : '';
        const sourceProject = int(mr['source_project_id']);
        const targetProject = int(mr['target_project_id']);
        if (sourceProject === null || sourceProject !== targetProject) return fail('refused', `${scope}: the branch is in a fork, whose protections cannot be read from here`);
        const ok = await checkPushable(source);
        if (!ok.ok) return ok;
        await client.send('PUT', `${mrPath(iid)}/rebase`, {});
        return { ok: true };
      } catch (err) {
        return failed(err, scope);
      }
    },
  };
}

function httpsOf(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 500) return null;
  try { return new URL(v).protocol === 'https:' ? v : null; } catch { return null; }
}
