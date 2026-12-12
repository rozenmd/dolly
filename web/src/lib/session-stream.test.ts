import { afterEach, expect, it, vi } from "vite-plus/test";
import { onSignedOut } from "./auth-state";
import { sessionsAction, watchSession, watchSessions } from "./session-stream";

class Socket {
  static instances: Socket[] = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event?: { code?: number }) => void) | null = null;
  close = vi.fn();
  constructor(readonly url: URL) {
    Socket.instances.push(this);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Socket.instances = [];
});

function setup() {
  vi.useFakeTimers();
  vi.stubGlobal("window", { location: { href: "https://dolly.example/" } });
  vi.stubGlobal("WebSocket", Socket);
  const update = vi.fn();
  const error = vi.fn();
  const stop = watchSession("a/b", update, error);

  return { update, error, stop };
}

it("receives snapshots without polling and closes on cleanup", () => {
  const { update, stop } = setup();
  const socket = Socket.instances[0];
  expect(socket.url.href).toBe("wss://dolly.example/api/sessions/a%2Fb/events");
  socket.onmessage!({ data: JSON.stringify({ entries: [], docs: {} }) });
  expect(update).toHaveBeenCalledWith({ entries: [], docs: {} });
  vi.advanceTimersByTime(60_000);
  expect(Socket.instances).toHaveLength(1);
  stop();
  expect(socket.close).toHaveBeenCalled();
  socket.onmessage!({ data: JSON.stringify({ entries: [], docs: {} }) });
  socket.onclose!();
  vi.advanceTimersByTime(60_000);
  expect(update).toHaveBeenCalledTimes(1);
  expect(Socket.instances).toHaveLength(1);
});

it("reconnects dropped sockets with backoff and cancels retries on cleanup", () => {
  const { stop, error } = setup();
  Socket.instances[0].onclose!();
  expect(error).toHaveBeenCalled();
  vi.advanceTimersByTime(1000);
  expect(Socket.instances).toHaveLength(2);
  Socket.instances[1].onclose!();
  vi.advanceTimersByTime(1999);
  expect(Socket.instances).toHaveLength(2);
  vi.advanceTimersByTime(1);
  expect(Socket.instances).toHaveLength(3);
  Socket.instances[2].onclose!();
  stop();
  vi.advanceTimersByTime(60_000);
  expect(Socket.instances).toHaveLength(3);
});

it("turns a minute of activity into two structural refreshes, not one per message", () => {
  // Scripted minute: two sessions move every five seconds, a status write at 20s and an archive
  // at 40s. Versions are the server's; activity deltas are applied in place.
  const messages = [];
  let version = 100;

  for (let tick = 0; tick < 12; tick++) {
    const previous = version;
    version += 1;
    messages.push({
      type: "sessions" as const,
      version,
      previous,
      sessions: [
        { id: "one", activity: `Editing file ${tick}` },
        { id: "two", activity: `Running test ${tick}` },
      ],
    });

    if (tick === 4 || tick === 8) {
      version += 1;
      messages.push({ type: "sessions" as const, version });
    }
  }

  let held = 100;
  let calls = 0;

  for (const message of messages) {
    const action = sessionsAction(held, message);

    if (action === "refresh") calls++;

    if (action !== "ignore") held = message.version;
  }

  // The old handler refetched on every one of these messages.
  expect(messages).toHaveLength(14);
  expect(calls).toBe(2);
});

it("refetches an activity delta that is not based on the held version", () => {
  const message = {
    type: "sessions" as const,
    version: 11,
    previous: 9,
    sessions: [{ id: "one", activity: "Reading" }],
  };

  expect(sessionsAction(8, message)).toBe("refresh");
  expect(sessionsAction(9, message)).toBe("apply-activity");
  expect(sessionsAction(11, { type: "sessions", version: 11 })).toBe("ignore");
});

it("rejects malformed snapshots", () => {
  const { update, error, stop } = setup();
  Socket.instances[0].onmessage!({ data: "not json" });
  expect(update).not.toHaveBeenCalled();
  expect(error).toHaveBeenCalled();
  expect(Socket.instances[0].close).toHaveBeenCalled();
  stop();
});

it("stops a revoked session socket: reported as a sign-out, with no retry", () => {
  const signedOut = vi.fn();
  const stopSignedOut = onSignedOut(signedOut);
  const { error, stop } = setup();

  Socket.instances[0].onclose!({ code: 4001 });

  expect(signedOut).toHaveBeenCalledTimes(1);
  // The page is about to show the gate, so it is not told the connection was merely lost.
  expect(error).not.toHaveBeenCalled();

  vi.advanceTimersByTime(60_000);
  expect(Socket.instances).toHaveLength(1);
  expect(signedOut).toHaveBeenCalledTimes(1);

  stopSignedOut();
  stop();
});

it("reads a revoked feed frame, and a 4001 close, as the same sign-out", () => {
  const signedOut = vi.fn();
  const stopSignedOut = onSignedOut(signedOut);
  vi.useFakeTimers();
  vi.stubGlobal("window", { location: { href: "https://dolly.example/" } });
  vi.stubGlobal("WebSocket", Socket);
  const change = vi.fn();
  const stop = watchSessions(change);

  // The feed says so first (src/auth-contract.ts's AuthFeedFrame); it is not a list change.
  Socket.instances[0].onmessage!({ data: JSON.stringify({ type: "auth", state: "revoked" }) });
  expect(signedOut).toHaveBeenCalledTimes(1);
  expect(change).not.toHaveBeenCalled();

  // Then it closes, which is the same news once more and the end of this socket.
  Socket.instances[0].onclose!({ code: 4001 });
  expect(signedOut).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(60_000);
  expect(Socket.instances).toHaveLength(1);

  stopSignedOut();
  stop();
});
