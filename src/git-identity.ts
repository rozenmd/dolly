
export type GitIdentity = { readonly name: string; readonly email: string };

export const COAUTHOR_RETRY_MS = 120_000;

export class CoauthorIdentity {
  private cached: { at: number; identity: GitIdentity | null } | undefined;
  private pending: Promise<GitIdentity | null> | undefined;

  constructor(private readonly now: () => number = Date.now) {}

  read(load: () => Promise<GitIdentity | null>): Promise<GitIdentity | null> {
    const cached = this.cached;

    if (
      cached !== undefined &&
      (cached.identity !== null || this.now() - cached.at < COAUTHOR_RETRY_MS)
    )
      return Promise.resolve(cached.identity);

    if (this.pending !== undefined) return this.pending;

    this.pending = load().then(
      (identity) => {
        this.cached = { at: this.now(), identity };
        this.pending = undefined;

        return identity;
      },
      (error) => {
        this.pending = undefined;

        throw error;
      },
    );

    return this.pending;
  }
}

export const GIT_COAUTHOR_ENV = "DOLLY_GIT_COAUTHOR";

export function githubNoreplyIdentity(user: { readonly id: number; readonly login: string }) {
  return { name: user.login, email: `${user.id}+${user.login}@users.noreply.github.com` };
}

export function agentGitIdentityEnv(bot: GitIdentity | null, coauthor: GitIdentity | null) {
  const env: Record<string, string> = {};

  if (bot?.name) {
    env.GIT_AUTHOR_NAME = bot.name;
    env.GIT_COMMITTER_NAME = bot.name;

    if (bot.email) {
      env.GIT_AUTHOR_EMAIL = bot.email;
      env.GIT_COMMITTER_EMAIL = bot.email;
    }
  }

  if (coauthor?.name && coauthor.email)
    env[GIT_COAUTHOR_ENV] = `${coauthor.name} <${coauthor.email}>`;

  return env;
}

export function commitAttributionPrompt(coauthor: GitIdentity | null) {
  if (!coauthor?.name || !coauthor.email) return undefined;

  return [
    `Commit trailers: Co-authored-by: ${coauthor.name} <${coauthor.email}>`,
    "Add the commit trailers to every commit, including GitHub write_file commits, each on its own line at the end of the message after a blank line.",
  ].join("\n");
}
