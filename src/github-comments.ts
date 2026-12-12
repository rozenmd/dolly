
export const COMMENTS_PAGE_BYTES = 45_000;

export const COMMENTS_SNAPSHOT_MS = 10 * 60_000;

export const MAX_COMMENT_SNAPSHOTS = 64;

export const MAX_LAST_COMMENTS = 32;

export function pruneSnapshots<K, V extends { expires: number }>(
  snapshots: Map<K, V>,
  now: number,
  limit: number,
): void {
  for (const [key, snapshot] of snapshots) if (snapshot.expires <= now) snapshots.delete(key);

  for (const key of snapshots.keys()) {
    if (snapshots.size <= limit) break;
    snapshots.delete(key);
  }
}

type Scalar = string | number | boolean | null;

export type Json = Scalar | readonly Json[] | { readonly [key: string]: Json };

export type Post = {
  id: number;
  author: string | null;
  created_at: string | null;
  url: string | null;
  body: string;

  trusted?: boolean;
};

export type CommentItem = {
  type: "comment" | "review" | "thread";
  id: number;
                                                                      
  at: string;
                                                                                                 
  fields: { readonly [key: string]: Scalar };
                      
  posts: readonly Post[];
};

const encoder = new TextEncoder();
const jsonBytes = (value: Json) => encoder.encode(JSON.stringify(value)).length;

const WIDE = 999_999;

function splitText(text: string, fits: (piece: string) => boolean) {
  const points = Array.from(text);
  const pieces: string[] = [];
  let start = 0;

  while (start < points.length) {
    let low = start + 1;
    let high = points.length;

    while (low < high) {
      const mid = Math.ceil((low + high) / 2);

      if (fits(points.slice(start, mid).join(""))) low = mid;
      else high = mid - 1;
    }

    pieces.push(points.slice(start, low).join(""));
    start = low;
  }

  return pieces.length ? pieces : [""];
}

const numbered = <T extends { readonly [key: string]: Json }>(parts: readonly T[]): Json[] =>
  parts.length === 1
    ? [...parts]
    : parts.map((part, index) => ({ ...part, part: index + 1, parts: parts.length }));

function single(item: CommentItem, budget: number) {
  const post = item.posts[0]!;

  const render = (body: string) => ({
    type: item.type,
    id: item.id,
    ...item.fields,
    author: post.author,
    ...(post.trusted !== undefined && { trusted: post.trusted }),
    created_at: post.created_at,
    url: post.url,
    body,
  });

  if (jsonBytes(render(post.body)) <= budget) return [render(post.body)];

  return numbered(
    splitText(
      post.body,
      (piece) => jsonBytes({ ...render(piece), part: WIDE, parts: WIDE }) <= budget,
    ).map(render),
  );
}

function thread(item: CommentItem, budget: number) {
  const head = { type: item.type, id: item.id, ...item.fields };

  const fits = (comments: readonly Json[]) =>
    jsonBytes({ ...head, part: WIDE, parts: WIDE, comments }) <= budget;

  const units = item.posts.flatMap((post) => {
    if (fits([post])) return [post];

    const marked = (body: string) => ({ ...post, body, body_part: WIDE, body_parts: WIDE });
    const pieces = splitText(post.body, (piece) => fits([marked(piece)]));

    return pieces.map((body, index) => ({
      ...post,
      body,
      body_part: index + 1,
      body_parts: pieces.length,
    }));
  });

  const groups: Json[][] = [];

  for (const unit of units) {
    const current = groups.at(-1);

    if (current && fits([...current, unit])) current.push(unit);
    else groups.push([unit]);
  }

  return numbered(groups.map((comments) => ({ ...head, comments })));
}

export function commentPages(items: readonly CommentItem[], budget = COMMENTS_PAGE_BYTES) {
  const parts = [...items]
    .sort((a, b) => (a.at === b.at ? b.id - a.id : a.at < b.at ? 1 : -1))
    .flatMap((item) =>
      item.type === "thread" ? thread(item, budget - 1) : single(item, budget - 1),
    );

  const pages: Json[][] = [];
  let size = 0;

  for (const part of parts) {
    const bytes = jsonBytes(part) + 1;
    const current = pages.at(-1);

    if (current && size + bytes <= budget) {
      current.push(part);
      size += bytes;
    } else {
      pages.push([part]);
      size = bytes;
    }
  }

  return pages;
}
