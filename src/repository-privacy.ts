/**
 * Keeps the names of repositories that aren't public out of what Dolly writes to public ones.
 *
 * A session can reach every repository the GitHub App is installed on, so its context (task
 * prompts, papercuts, earlier tool output) often mentions private ones. Text written to a public
 * repository (a pull request, review, comment, commit message or file) is checked here first, and
 * the write is refused when it names a repository that isn't public.
 */

/** A repository the App can access, with what GitHub says about its visibility. */
export type KnownRepository = {
  fullName: string;
  /** GitHub reports `private: true` for internal repositories as well. */
  private: boolean;
  visibility?: string | null;
};

export type Visibility = "public" | "private" | "internal" | "unknown";

/** Public only when GitHub says so; anything else is treated as private. */
export function isPublic(repository: Pick<KnownRepository, "private" | "visibility">) {
  return (
    repository.private === false &&
    (repository.visibility == null || repository.visibility === "public")
  );
}

export function visibilityOf(repository: Pick<KnownRepository, "private" | "visibility">) {
  if (isPublic(repository)) return "public" as const;

  return repository.visibility === "internal" ? ("internal" as const) : ("private" as const);
}

/**
 * Words that make poor evidence on their own: a repository called `website` or `api-server`
 * shares its name with ordinary prose, so only its full `owner/name` is matched.
 */
const COMMON = new Set(
  (
    "a an and the of for to in on my our your app apps application api apis web www site sites " +
    "website websites page pages home homepage landing server servers service services client " +
    "clients backend frontend front back end mobile ios android desktop cli tool tools util " +
    "utils utility utilities lib libs library libraries core common shared base kit sdk docs doc " +
    "documentation blog notes wiki readme config configs configuration settings dotfiles infra " +
    "infrastructure deploy deployment deployments ops devops ci cd build builds scripts script " +
    "test tests testing demo demos example examples sample samples sandbox playground template " +
    "templates starter boilerplate scaffold admin dashboard portal console panel ui ux design " +
    "assets static public private internal data database db models model schema schemas worker " +
    "workers job jobs queue cron bot bots plugin plugins extension extensions action actions " +
    "workflow workflows github gitlab hub main master dev develop development prod production " +
    "staging stage beta alpha old new legacy next v1 v2 v3 monorepo mono repo repos project " +
    "projects code source src dist pkg package packages module modules archive backup backups " +
    "mirror fork terraform docker kubernetes k8s helm charts chart proxy gateway auth login " +
    "account accounts user users billing payments email mail search store shop cart editor " +
    "viewer player chat game games engine agent agents assistant personal work tmp temp misc " +
    "stuff hello world experiment experiments prototype poc mvp research"
  ).split(" "),
);

const tokens = (name: string) =>
  name
    .toLowerCase()
    .split(/[-_.]+/)
    .filter(Boolean);

/**
 * Whether a short name is distinctive enough to stand for its repository in prose: not a common
 * word or a compound of only common words and digits, and at least four characters long.
 */
export function distinctiveName(name: string) {
  const parts = tokens(name);

  return name.length >= 4 && parts.some((part) => !COMMON.has(part) && !/^v?\d+$/.test(part));
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A name bounded by characters that can't continue a GitHub name: `-`, `_` and `.` join name
 * parts, but a `.` that ends a sentence (not followed by a name character) is a boundary.
 */
const bounded = (name: string) =>
  new RegExp(`(?<![A-Za-z0-9_.-])${escape(name)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`, "i");

/**
 * The repositories that aren't public, each with the names that stand for it in text going to
 * `target`: its full `owner/name` (also inside URLs), and its short name alone when that is
 * distinctive and no public repository, the target or an account shares it, so `owner/website`
 * is caught but the word "website" isn't. The target's own name never counts.
 */
export function privateNames(target: string, repositories: readonly KnownRepository[]) {
  const own = target.toLowerCase();
  const [ownOwner, ownName] = own.split("/");
  const shared = new Set([ownName, ownOwner]);

  for (const repository of repositories) {
    const [owner, name] = repository.fullName.toLowerCase().split("/");
    shared.add(owner);

    if (isPublic(repository)) shared.add(name);
  }

  return repositories.flatMap((repository) => {
    if (isPublic(repository) || repository.fullName.toLowerCase() === own) return [];
    const name = repository.fullName.split("/")[1];

    return [
      {
        fullName: repository.fullName,
        names:
          distinctiveName(name) && !shared.has(name.toLowerCase())
            ? [repository.fullName, name]
            : [repository.fullName],
      },
    ];
  });
}

/** The repositories `text` written to `target` names that aren't public, as `owner/name`. */
export function privateMentions(
  text: string,
  target: string,
  repositories: readonly KnownRepository[],
): string[] {
  return privateNames(target, repositories).flatMap((repository) =>
    repository.names.some((name) => bounded(name).test(text)) ? [repository.fullName] : [],
  );
}

/**
 * `text` with every name of a repository that isn't public replaced, for text posted on the
 * session's behalf with no chance to rewrite it, such as its answer to a pull request comment.
 */
export function redactPrivate(
  text: string,
  target: string,
  repositories: readonly KnownRepository[],
) {
  // Full names first, so `owner/name` doesn't become `owner/[a private repository]`.
  const names = privateNames(target, repositories)
    .flatMap((repository) => repository.names)
    .sort((a, b) => b.length - a.length);

  return names.reduce(
    (redacted, name) =>
      redacted.replace(new RegExp(bounded(name).source, "gi"), "[a private repository]"),
    text,
  );
}

/** The refusal a write to a public repository gets when it names repositories that aren't. */
export function privacyRefusal(
  target: string,
  where: string,
  names: readonly string[],
  retry = "then try again",
) {
  const listed = names.join(", ");

  return `Nothing was written: ${target} is public, and this ${where} names ${names.length === 1 ? "a repository" : "repositories"} that ${names.length === 1 ? "isn't" : "aren't"} public (${listed}). Rewrite it without anything about those repositories (no names, paths, code, versions, sizes, timings, errors or issue/PR links), describing them neutrally, for example "a larger private repository", ${retry}.`;
}

/** The rule every session follows when writing to a public repository. */
export const PUBLIC_WRITE_RULE =
  "When writing to a public repository (pull request title or body, review, comment, commit message or file content), never include anything about other repositories the owner hasn't made public: no names, paths, code, versions, sizes, timings, errors or issue/PR links. Describe them neutrally instead, such as \"a larger private repository\". If you're unsure whether a repository is public, treat it as private.";
