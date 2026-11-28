/**
 * From a project's integration setting to the client of ITS forge. GitHub and
 * GitLab projects live side by side: the forge is read from the project's own
 * setting every time, never from a global choice, and a project with no
 * setting resolves to GitHub, as it always did. `pr_open`, the poller and the
 * landing close resolve their client here and nowhere else.
 */
import type { ForgeRunners } from './host/forge.js';
import { forgeVocabulary, githubProvider, type ForgeProvider, type ForgeVocabulary } from './host/forge-provider.js';
import { gitlabReader, type GitlabReader } from './gitlab-read.js';
import { gitlabWriter, type GitlabWriter } from './gitlab-write.js';
import { gitlabClient, type GitlabClient, type GitlabClientDeps } from './gitlab-client.js';
import type { ProjectIntegration } from './project-integration.js';

export type ForgeAdapter =
  | { forge: 'github'; vocabulary: Readonly<ForgeVocabulary>; provider: ForgeProvider }
  | { forge: 'gitlab'; vocabulary: Readonly<ForgeVocabulary>; client: GitlabClient; reader: GitlabReader; writer: GitlabWriter };

export type ForgeAdapterDeps = { runners?: ForgeRunners; gitlab?: GitlabClientDeps };

/** `slug` is the Timon project: the vault checks the identity's grant against it. */
export function forgeAdapterFor(integration: ProjectIntegration, slug: string, deps: ForgeAdapterDeps = {}): ForgeAdapter {
  if (integration.forge === 'gitlab') {
    const client = gitlabClient(integration, slug, deps.gitlab);
    const reader = gitlabReader(client, integration.project_path);
    return { forge: 'gitlab', vocabulary: forgeVocabulary('gitlab'), client, reader, writer: gitlabWriter(client, reader, integration.project_path) };
  }
  return { forge: 'github', vocabulary: forgeVocabulary('github'), provider: githubProvider(integration.gh_config_dir, deps.runners) };
}
