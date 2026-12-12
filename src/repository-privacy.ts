
export type KnownRepository = {
  fullName: string;
                                                                          
  private: boolean;
  visibility?: string | null;
};

export type Visibility = "public" | "private" | "internal" | "unknown";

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

export function distinctiveName(name: string) {
  const parts = tokens(name);

  return name.length >= 4 && parts.some((part) => !COMMON.has(part) && !/^v?\d+$/.test(part));
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const bounded = (name: string) =>
  new RegExp(`(?<![A-Za-z0-9_.-])${escape(name)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`, "i");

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

export function privateMentions(
  text: string,
  target: string,
  repositories: readonly KnownRepository[],
): string[] {
  return privateNames(target, repositories).flatMap((repository) =>
    repository.names.some((name) => bounded(name).test(text)) ? [repository.fullName] : [],
  );
}

export function redactPrivate(
  text: string,
  target: string,
  repositories: readonly KnownRepository[],
) {
                                                                                     
  const names = privateNames(target, repositories)
    .flatMap((repository) => repository.names)
    .sort((a, b) => b.length - a.length);

  return names.reduce(
    (redacted, name) =>
      redacted.replace(new RegExp(bounded(name).source, "gi"), "[a private repository]"),
    text,
  );
}

export function privacyRefusal(
  target: string,
  where: string,
  names: readonly string[],
  retry = "then try again",
) {
  const listed = names.join(", ");

  return `Nothing was written: ${target} is public, and this ${where} names ${names.length === 1 ? "a repository" : "repositories"} that ${names.length === 1 ? "isn't" : "aren't"} public (${listed}). Rewrite it without anything about those repositories (no names, paths, code, versions, sizes, timings, errors or issue/PR links), describing them neutrally, for example "a larger private repository", ${retry}.`;
}

export const PUBLIC_WRITE_RULE =
  "When writing to a public repository (pull request title or body, review, comment, commit message or file content), never include anything about other repositories the owner hasn't made public: no names, paths, code, versions, sizes, timings, errors or issue/PR links. Describe them neutrally instead, such as \"a larger private repository\". If you're unsure whether a repository is public, treat it as private.";
