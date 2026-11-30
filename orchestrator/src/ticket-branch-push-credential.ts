/**
 * The credential of a ticket-branch push over https.
 *
 * The daemon has no terminal and no `gh` for a GitLab remote, so a bare
 * `git push` to an https URL dies with "could not read Username". The
 * project's token lives in the vault as a `git` broker identity
 * (`secrets/broker.ts`); this module hands it to ONE git process through a
 * temporary credential helper given with `-c`, the way `host/forge-scratch.ts`
 * does with `gh` for GitHub.
 *
 * The value never appears in a command line, a URL, a file or a log: it rides
 * in the environment of the git child only, and the inline helper reads it
 * from there. The helper answers for the one host of the remote, so a
 * redirect to another host gets nothing. What git says afterwards goes through
 * `scrubbed`, which drops the value even when a server echoes it.
 */
import { BrokerDeniedError, brokerGitCredential, type BrokerCaller, type BrokerGitCredential } from './secrets/broker.js';
import { urlAuthority } from './git-remote-url.js';

/** The host as git sends it in `host=` (port only when the URL names one), for an http(s) remote. */
export function credentialHostOf(remoteUrl: string): string | null {
  const url = remoteUrl.trim();
  if (!/^https?:\/\//i.test(url)) return null; // ssh and local remotes use keys, not a helper
  const a = urlAuthority(url);
  if (!a || a.host.startsWith('[')) return null;
  return a.port ? `${a.host}:${a.port}` : a.host;
}

/** A line of git's credential protocol cannot carry a newline or a NUL. */
const PROTOCOL_SAFE = /^[^\r\n\0]+$/;

/**
 * Reads `get`, answers only when `host=` is the expected one, ignores `store`
 * and `erase`. The variables are read by the shell at run time: nothing of
 * the value is in the text below.
 */
const HELPER =
  '!f() { test "$1" = get || exit 0; h=; while IFS= read -r l; do case "$l" in host=*) h="${l#host=}";; esac; done; ' +
  'test "$h" = "$TIMON_PUSH_HOST" || exit 0; ' +
  'echo "username=$TIMON_PUSH_USER"; echo "password=$TIMON_PUSH_PASSWORD"; }; f';

export type PushCredential = {
  /** Goes before the git subcommand: a reset of the helper list, then ours. */
  configArgs: string[];
  /** Added to the environment of the git child, nowhere else. */
  env: Record<string, string>;
  /** Removes the value from text git or a server printed. */
  scrub: (text: string) => string;
};

export function pushCredential(host: string, cred: BrokerGitCredential): PushCredential | null {
  if (!PROTOCOL_SAFE.test(cred.password) || !PROTOCOL_SAFE.test(cred.username)) return null;
  return {
    configArgs: ['-c', 'credential.helper=', '-c', `credential.helper=${HELPER}`],
    env: { TIMON_PUSH_HOST: host, TIMON_PUSH_USER: cred.username, TIMON_PUSH_PASSWORD: cred.password },
    scrub: (text) => scrubbed(text, cred),
  };
}

/** `text` without the password, the username, or the base64 of the Basic header they make. */
export function scrubbed(text: string, cred: BrokerGitCredential): string {
  const basic = Buffer.from(`${cred.username}:${cred.password}`).toString('base64');
  let out = text;
  for (const secret of [cred.password, basic]) if (secret) out = out.split(secret).join('***');
  return out;
}

export type CredentialLookup =
  | { kind: 'none' }
  | { kind: 'ready'; credential: PushCredential }
  | { kind: 'refused'; reason: string };

/**
 * The credential for `remoteUrl`, if a git identity of the vault covers its
 * host. No identity is not an error (the push may rely on another helper);
 * an identity this mission may not use, or that cannot be opened, is.
 */
export function lookupPushCredential(
  remoteUrl: string,
  caller: BrokerCaller,
  broker: (host: string, caller: BrokerCaller) => BrokerGitCredential = brokerGitCredential,
): CredentialLookup {
  const host = credentialHostOf(remoteUrl);
  if (!host) return { kind: 'none' };
  try {
    const cred = broker(host.split(':')[0]!, caller);
    const credential = pushCredential(host, cred);
    return credential ? { kind: 'ready', credential } : { kind: 'refused', reason: `the git identity for ${host} holds a value git cannot be given` };
  } catch (e) {
    if (e instanceof BrokerDeniedError && e.code === 'unknown-identity') return { kind: 'none' };
    if (e instanceof BrokerDeniedError) return { kind: 'refused', reason: e.message };
    return { kind: 'refused', reason: `the git identity for ${host} could not be read` };
  }
}

