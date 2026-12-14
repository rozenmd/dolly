import { RequestError } from "./api";
import {
  instructionLimits,
  readInstructionHead,
  utf8Bytes,
  validReason,
  writeInstruction,
  type InstructionFile,
  type Revision,
} from "./instructions";

type Draft = { base: string | null; text: string; original: string; reason: string };

type Attempt = Pick<Draft, "base" | "text" | "reason"> & { revision?: string };

type Notice =
  | { kind: "saved" | "error"; message: string }
  | { kind: "conflict"; attempt: Attempt }
  | { kind: "unverified"; attempt: Attempt; expected: string | null };

type View = {
  head?: Revision | null;
  draft?: Draft;
  readError?: string;
  notice?: Notice;
  busy: boolean;
  reading: boolean;
};

const initial: View = { busy: false, reading: false };

function createFileStore(scope: string, file: InstructionFile, invalidate: () => void) {
  const listeners = new Set<() => void>();
  let view = initial;
  let reading: AbortController | undefined;
  let generation = 0;

  function publish(next: Partial<View>) {
    view = { ...view, ...next };

    for (const notify of listeners) notify();
  }

  function cancelRead() {
    generation++;
    reading?.abort();
    reading = undefined;
  }

  async function refresh() {
    if (view.busy) return;
    cancelRead();
    const current = generation;
    const controller = new AbortController();
    reading = controller;
    publish({ reading: true, readError: undefined });

    try {
      const head = await readInstructionHead(scope, file, controller.signal);

      if (current !== generation) return;

      const sameRevision =
        view.head?.revisionId === head?.revisionId && view.head?.text === head?.text;

      const notice = view.notice?.kind === "saved" && !sameRevision ? undefined : view.notice;
      publish({ head, reading: false, notice });
    } catch {
      if (current === generation) {
        publish({ readError: "Could not load the current revision.", reading: false });
      }
    } finally {
      if (current === generation) reading = undefined;
    }
  }

  function subscribe(notify: () => void) {
    listeners.add(notify);

    if (!reading && !view.busy) void refresh();

    return () => {
      listeners.delete(notify);

      if (listeners.size !== 0 || view.busy) return;
      cancelRead();
      view = { ...view, reading: false };
    };
  }

  function edit(field: "text" | "reason", value: string) {
    if (view.busy || view.head === undefined || view.notice?.kind === "unverified") return;
    const text = view.head?.text ?? "";

    const previous = view.draft ?? {
      base: view.head?.revisionId ?? null,
      text,
      original: text,
      reason: "",
    };

    const draft = { ...previous, [field]: value };
    const preserve = view.notice?.kind === "conflict";
    publish({
      draft: draft.text !== draft.original || draft.reason ? draft : undefined,
      notice: preserve ? view.notice : undefined,
    });
  }

  function discard() {
    if (!view.busy) publish({ draft: undefined, notice: undefined });
  }

  function keepDraft() {
    const { draft, head, notice, busy, reading, readError } = view;

    if (!draft || head === undefined || notice?.kind !== "conflict" || busy || reading || readError)
      return;
    publish({
      draft: { ...draft, base: head?.revisionId ?? null, original: head?.text ?? "" },
      notice: undefined,
    });
  }

  async function verify(attempt: Attempt, expected: string | null) {
    let live: Revision | null | undefined;

    try {
      live = await readInstructionHead(scope, file);
    } catch {
      live = undefined;
    }

    if (expected && live?.revisionId === expected && live.text === attempt.text) {
      publish({
        head: live,
        draft: undefined,
        notice: { kind: "saved", message: "Saved and verified." },
        busy: false,
      });
    } else {
      publish({
        head: live === undefined ? view.head : live,
        notice: { kind: "unverified", attempt, expected },
        busy: false,
      });
    }
  }

  async function change(attempt: Attempt) {
    if (
      view.busy ||
      view.notice?.kind === "conflict" ||
      view.notice?.kind === "unverified" ||
      !validReason(attempt.reason) ||
      utf8Bytes(attempt.text) > instructionLimits[file]
    )
      return;
    cancelRead();
    publish({ busy: true, reading: false, notice: undefined, readError: undefined });
    const base = attempt.base;
    const reason = attempt.reason.trim();
    let expected: string | null = null;

    try {
      const result = await writeInstruction(
        scope,
        file,
        attempt.revision
          ? { base, reason, revision: attempt.revision }
          : { base, reason, text: attempt.text },
      );

      if (result.conflict) {
        publish({ head: result.head, notice: { kind: "conflict", attempt }, busy: false });

        return;
      }

      const returned = result.head?.revisionId;
      expected = returned && returned !== base ? returned : null;
    } catch (error) {
      if (error instanceof RequestError && [400, 401, 403, 404, 413, 503].includes(error.status)) {
        publish({ notice: { kind: "error", message: error.message }, busy: false });

        return;
      }
    }

    await verify(attempt, expected);
    invalidate();
  }

  return {
    subscribe,
    getSnapshot: () => view,
    getServerSnapshot: () => initial,
    refresh,
    edit,
    discard,
    keepDraft,
    save: () => view.draft && change(view.draft),
    restore: (revision: Revision, base: string | null, reason: string) =>
      change({ base, reason, revision: revision.revisionId, text: revision.text }),
    check: () => {
      const notice = view.notice;

      if (view.busy || notice?.kind !== "unverified") return;
      cancelRead();
      publish({ busy: true, reading: false, readError: undefined });

      return verify(notice.attempt, notice.expected);
    },
  };
}

export type InstructionStore = ReturnType<typeof createFileStore>;

export type InstructionView = ReturnType<InstructionStore["getSnapshot"]>;

function createInstructionUpdates() {
  const listeners = new Set<() => void>();
  let writes = 0;
  let effective = 0;

  function invalidateEffective() {
    effective++;

    for (const listener of listeners) listener();
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    writes: () => writes,
    effective: () => effective,
    invalidateEffective,
    writeSettled() {
      writes++;
      invalidateEffective();
    },
  };
}

const stores = new Map<string, InstructionStore>();
let storeOwner: string | undefined;
let updates = createInstructionUpdates();

export function instructionUpdates(owner: string) {
  if (storeOwner !== owner) {
    stores.clear();
    storeOwner = owner;
    updates = createInstructionUpdates();
  }

  return updates;
}

export function instructionStore(owner: string, scope: string, file: InstructionFile) {
  const { writeSettled } = instructionUpdates(owner);
  const key = JSON.stringify([scope, file]);
  const existing = stores.get(key);

  if (existing) return existing;

  const entry = createFileStore(scope, file, writeSettled);
  stores.set(key, entry);

  return entry;
}
