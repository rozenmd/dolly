import type { ConversationId, Cursor, TaskQuery, Tx } from "@earendil-works/pi-durable";

export type LiveTask = Awaited<ReturnType<Tx["scanTasks"]>>["items"][number];

export type LiveTaskQuery = {
  readonly status: NonNullable<TaskQuery["status"]>;
  readonly conversationId?: ConversationId;
  readonly background?: boolean;
  readonly kind?: string;
};

const PAGE = 100;

function matches(task: LiveTask, query: LiveTaskQuery) {
                                                                                                   
  if (query.background !== undefined && (task.background ?? false) !== query.background)
    return false;

  if (query.conversationId !== undefined && task.conversationId !== query.conversationId)
    return false;

  return query.kind === undefined || task.kind === query.kind;
}

export async function scanLive(tx: Tx, query: LiveTaskQuery, wanted = Infinity) {
  const items: LiveTask[] = [];

  const scan: TaskQuery = { status: query.status };

  let cursor: Cursor | undefined;

  do {
    const page = await tx.scanTasks(scan, PAGE, cursor);

    for (const task of page.items) {
      if (!matches(task, query)) continue;

      items.push(task);

      if (items.length >= wanted) return { items };
    }

    cursor = page.next;
  } while (cursor);

  return { items };
}

export async function anyLive(tx: Tx, query: LiveTaskQuery) {
  return (await scanLive(tx, query, 1)).items[0];
}
