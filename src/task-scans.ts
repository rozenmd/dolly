import type { ConversationId, Cursor, TaskQuery, Tx } from "@earendil-works/pi-durable";

/**
 * Live-task scans that cost the status's rows, not the object's task history.
 *
 * `scanTasks` filtered by `background` or `kind` beside a `status` is answered from that column's
 * single-column index (`tasks_by_background`, `tasks_by_kind`): SQLite walks every row the object
 * holds with that value and filters by status as it goes. The tasks table keeps its terminal rows,
 * so such a scan costs the object's whole task history instead of its live work. Measured on a
 * seeded object (test/agent-rows-read.test.ts), with 20,000 finished tasks:
 *
 *   {status, background}                     20,025 rows read, 25 returned
 *   {status, kind}                            every row of that kind
 *   {status} alone                            tasks_by_status (status, id): the live rows only
 *
 * So the filters run here, on the page's records, and only the status reaches the query: the
 * conversation too, because `{conversationId, status}` is answered from `tasks_by_conversation`,
 * which holds every task that conversation ever created. Every caller pages to the end exactly as
 * before: a page that holds no match keeps its cursor moving, so a match on a later page is still
 * found.
 */

/** One live task, as `scanTasks` returns it. */
export type LiveTask = Awaited<ReturnType<Tx["scanTasks"]>>["items"][number];

/** The task a caller is looking for: a status, and the fields `scanTasks` cannot filter cheaply. */
export type LiveTaskQuery = {
  readonly status: NonNullable<TaskQuery["status"]>;
  readonly conversationId?: ConversationId;
  readonly background?: boolean;
  readonly kind?: string;
};

/** Tasks per page, as the scans this replaces asked for. */
const PAGE = 100;

/** Whether a stored task matches the filters that must not reach the query. */
function matches(task: LiveTask, query: LiveTaskQuery) {
  // A record written before the field existed has no background, and SQL compares a NULL as false.
  if (query.background !== undefined && (task.background ?? false) !== query.background)
    return false;

  if (query.conversationId !== undefined && task.conversationId !== query.conversationId)
    return false;

  return query.kind === undefined || task.kind === query.kind;
}

/**
 * The first `wanted` live tasks matching `query` (all of them by default), oldest first.
 *
 * The query carries the status alone, so it reads the object's live rows whatever its history.
 * The conversation, `background` and `kind` are applied to each page's records, and the cursor
 * keeps paging while more pages hold candidates, so a match on the last page is found just as it
 * was with the filters in the query.
 */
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

/** Whether any live task matches, without reading further pages than finding one takes. */
export async function anyLive(tx: Tx, query: LiveTaskQuery) {
  return (await scanLive(tx, query, 1)).items[0];
}
