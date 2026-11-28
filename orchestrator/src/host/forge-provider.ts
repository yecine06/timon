/**
 * The forge as one interface, whichever forge it is. `githubForge()` (in
 * `forge.ts`) already carries every gesture the daemon makes on a forge; this
 * module names that surface `ForgeProvider`, adds what a second forge must say
 * about itself (its kind, how it calls a change request, how it spells a
 * repository), and picks the provider of a project (`forgeFor`).
 *
 * The GitHub provider is `githubForge()` plus those few members: no command it
 * runs and no answer it gives changes. A forge the daemon cannot drive yet is
 * refused by `forgeFor` rather than silently handled as GitHub.
 *
 * Failure codes are `forge_missing` and `forge_failed`; GitHub's own provider
 * still answers `gh_missing` and `gh_failed`, which stay valid aliases so no
 * caller or stored value breaks. `canonicalForgeCode` reads either spelling.
 */
import {
  githubForge, githubRepoFromUrl, GITHUB_REPO, type Forge, type ForgeBranchWriter, type ForgeCheckLogReader, type ForgeChecksReader,
  type ForgeCommentWriter, type ForgeIssueCloser, type ForgeIssueReader, type ForgeIssueStateReader, type ForgeReader, type ForgeReviewsReader,
  type ForgeRunners,
} from './forge.js';

export const FORGE_KINDS = ['github', 'gitlab'] as const;
export type ForgeKind = (typeof FORGE_KINDS)[number];

/** What a forge calls the thing that proposes a branch for merging. */
export type ForgeVocabulary = {
  /** `pull request` or `merge request`, as the interface says it. */
  change: string;
  /** Short form: `PR` or `MR`. */
  abbreviation: string;
  /** Prefix a reference to a change carries in text: `#12` or `!12`. */
  changeRef: string;
  /** What the forge calls a group of repositories' owner: `owner` or `namespace`. */
  owner: string;
};

/** Both spellings of a missing or failing forge client; the `gh_*` ones are
 *  the aliases GitHub's provider keeps answering. */
export type ForgeFailureCode =
  | 'forge_missing' | 'forge_failed' | 'gh_missing' | 'gh_failed' | 'timed_out' | 'unexpected_answer';

export type CanonicalForgeFailureCode = 'forge_missing' | 'forge_failed' | 'timed_out' | 'unexpected_answer';

/** The `forge_*` spelling of a failure code, whichever one a provider used. */
export function canonicalForgeCode(code: ForgeFailureCode): CanonicalForgeFailureCode {
  if (code === 'gh_missing') return 'forge_missing';
  if (code === 'gh_failed') return 'forge_failed';
  return code;
}

/** Every gesture the daemon makes on a forge. */
export type ForgeProviderOperations =
  & Forge & ForgeReader & ForgeChecksReader & ForgeCheckLogReader & ForgeIssueReader & ForgeCommentWriter
  & ForgeBranchWriter & ForgeReviewsReader & ForgeIssueCloser & ForgeIssueStateReader;

export interface ForgeProvider extends ForgeProviderOperations {
  readonly kind: ForgeKind;
  readonly vocabulary: ForgeVocabulary;
  /** The repository path of a remote URL on this forge, or null. */
  parseRepo(url: string): string | null;
  /** Whether `repo` is a path this forge's API accepts. */
  isRepo(repo: string): boolean;
  /** Opens a change request for the pushed branch; one already open for the
   *  same branches is reported as `existing`, not as a failure. */
  createChange: Forge['createPullRequest'];
  /** Open, closed or merged, and the merge commit when there is one. */
  readState: ForgeReader['pullRequest'];
}

export const GITHUB_VOCABULARY: Readonly<ForgeVocabulary> = Object.freeze({
  change: 'pull request', abbreviation: 'PR', changeRef: '#', owner: 'owner',
});

/** GitHub through `gh`: `githubForge()` named as a provider. */
export function githubProvider(configDir: string | null, runners: ForgeRunners = {}): ForgeProvider {
  const forge = githubForge(configDir, runners);
  return Object.assign(forge, {
    kind: 'github' as const,
    vocabulary: GITHUB_VOCABULARY,
    parseRepo: githubRepoFromUrl,
    isRepo: (repo: string) => GITHUB_REPO.test(repo),
    createChange: forge.createPullRequest.bind(forge),
    readState: forge.pullRequest.bind(forge),
  });
}

export const GITLAB_VOCABULARY: Readonly<ForgeVocabulary> = Object.freeze({
  change: 'merge request', abbreviation: 'MR', changeRef: '!', owner: 'namespace',
});

/** The words a forge uses for a change request. Texts shown to a person call
 *  it a "MR" on GitLab and a "PR" on GitHub: take the word from here. */
export function forgeVocabulary(forge: string): Readonly<ForgeVocabulary> {
  return forge === 'gitlab' ? GITLAB_VOCABULARY : GITHUB_VOCABULARY;
}

/** `MR` on GitLab, `PR` on GitHub (and on any forge not known: GitHub's words). */
export function mrLabel(forge: string): string {
  return forgeVocabulary(forge).abbreviation;
}

/** `merge request` on GitLab, `pull request` on GitHub. */
export function changeLabel(forge: string): string {
  return forgeVocabulary(forge).change;
}

/** What a forge the daemon cannot drive yet answers when asked for a provider. */
export class ForgeUnsupportedError extends Error {
  constructor(readonly forge: string) {
    super(`no provider for the forge "${forge}"`);
    this.name = 'ForgeUnsupportedError';
  }
}

/** The provider of a project's integration setting: the one place a setting
 *  becomes a forge client. The forge is the project's own; nothing global
 *  decides it. GitLab has an HTTP client (`gitlab-client.ts`) but no
 *  `ForgeProvider` yet, and is refused here rather than handled as GitHub. */
export function forgeFor(
  integration: { forge: string; gh_config_dir: string | null }, runners: ForgeRunners = {},
): ForgeProvider {
  if (integration.forge === 'github') return githubProvider(integration.gh_config_dir, runners);
  throw new ForgeUnsupportedError(integration.forge);
}
