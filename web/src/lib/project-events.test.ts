import { afterEach, expect, it, vi } from "vite-plus/test";
import { onSignedOut } from "./auth-state";
import { coalesceProjectEvents, projectEvent, watchProjects } from "./project-events";

class Socket {
  static instances: Socket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event?: { code: number }) => void) | null = null;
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
  vi.stubGlobal("window", { location: { href: "https://dolly.example/issues" } });
  vi.stubGlobal("WebSocket", Socket);
  const open = vi.fn();
  const event = vi.fn();
  const stop = watchProjects(open, event);

  return { open, event, stop };
}

it("reads a projects event with and without codes, and rejects anything else", () => {
  expect(projectEvent(JSON.stringify({ type: "projects", version: 3, codes: ["ACME"] }))).toEqual({
    type: "projects",
    version: 3,
    codes: ["ACME"],
  });
  expect(projectEvent(JSON.stringify({ type: "projects", version: 4 }))).toEqual({
    type: "projects",
    version: 4,
  });
  expect(projectEvent(JSON.stringify({ type: "sessions", version: 4 }))).toBeNull();
  expect(projectEvent("not json")).toBeNull();
});

it("opens the tracker feed and rereads on every open", () => {
  const { open, stop } = setup();
  const socket = Socket.instances[0];

  expect(socket.url.href).toBe("wss://dolly.example/api/projects/events");
  socket.onopen!();
  expect(open).toHaveBeenCalledTimes(1);
  socket.onclose!();
  vi.advanceTimersByTime(1000);
  expect(Socket.instances).toHaveLength(2);
  Socket.instances[1].onopen!();
  expect(open).toHaveBeenCalledTimes(2);
  stop();
});

it("applies a newer event and ignores versions a connection already passed", () => {
  const { event, stop } = setup();
  const socket = Socket.instances[0];

  socket.onopen!();
  socket.onmessage!({
    data: JSON.stringify({ type: "projects", version: 5, codes: ["ACME"] }),
  });
  socket.onmessage!({
    data: JSON.stringify({ type: "projects", version: 4, codes: ["BOLT"] }),
  });
  socket.onmessage!({
    data: JSON.stringify({ type: "projects", version: 5, codes: ["BOLT"] }),
  });
  expect(event).toHaveBeenCalledTimes(1);
  expect(event).toHaveBeenCalledWith({ type: "projects", version: 5, codes: ["ACME"] });

  // A new connection starts a new version sequence.
  socket.onclose!();
  vi.advanceTimersByTime(1000);
  Socket.instances[1].onopen!();
  Socket.instances[1].onmessage!({
    data: JSON.stringify({ type: "projects", version: 1 }),
  });
  expect(event).toHaveBeenCalledTimes(2);
  stop();
});

it("reports a tracker-off close once and does not reconnect", () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { location: { href: "https://dolly.example/issues" } });
  vi.stubGlobal("WebSocket", Socket);
  const close = vi.fn();
  const stop = watchProjects(vi.fn(), vi.fn(), (code) => close(code));

  Socket.instances[0].onclose!({ code: 1000 });
  expect(close).toHaveBeenCalledWith(1000);
  vi.advanceTimersByTime(30_000);
  expect(Socket.instances).toHaveLength(1);
  stop();
});

it("backs off dropped sockets and stops retrying on cleanup", () => {
  const { stop } = setup();

  Socket.instances[0].onclose!();
  vi.advanceTimersByTime(999);
  expect(Socket.instances).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(Socket.instances).toHaveLength(2);

  Socket.instances[1].onclose!();
  vi.advanceTimersByTime(1999);
  expect(Socket.instances).toHaveLength(2);
  vi.advanceTimersByTime(1);
  expect(Socket.instances).toHaveLength(3);

  stop();
  Socket.instances[2].onclose!();
  vi.advanceTimersByTime(60_000);
  expect(Socket.instances).toHaveLength(3);
});

it("coalesces a burst into one refresh without losing a code", () => {
  vi.useFakeTimers();
  const flushed: (readonly string[] | undefined)[] = [];
  const burst = coalesceProjectEvents((codes) => flushed.push(codes));

  burst.add(["ACME"]);
  burst.add(["BOLT"]);
  burst.add(["ACME"]);
  vi.advanceTimersByTime(249);
  expect(flushed).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(flushed).toEqual([["ACME", "BOLT"]]);

  for (let index = 0; index < 10; index += 1) burst.add([`P${index}`]);
  vi.advanceTimersByTime(250);
  expect(flushed).toHaveLength(2);
  expect(flushed[1]).toHaveLength(10);
});

it("lets an everything frame cover named codes in the same burst and clears on reconnect", () => {
  vi.useFakeTimers();
  const flushed: (readonly string[] | undefined)[] = [];
  const burst = coalesceProjectEvents((codes) => flushed.push(codes));

  burst.add(["ACME"]);
  burst.add();
  burst.add(["BOLT"]);
  vi.advanceTimersByTime(250);
  expect(flushed).toEqual([undefined]);

  burst.add(["ACME"]);
  burst.clear();
  vi.advanceTimersByTime(250);
  expect(flushed).toEqual([undefined]);
});

it("flushes a sustained stream at the maximum wait", () => {
  vi.useFakeTimers();
  const flushed: (readonly string[] | undefined)[] = [];
  const burst = coalesceProjectEvents((codes) => flushed.push(codes), 250, 1_000);

  for (let index = 0; index < 10; index += 1) {
    burst.add([`P${index}`]);
    vi.advanceTimersByTime(100);
  }

  expect(flushed).toHaveLength(1);
  expect(flushed[0]).toEqual(["P0", "P1", "P2", "P3", "P4", "P5", "P6", "P7", "P8", "P9"]);

  burst.clear();
  vi.advanceTimersByTime(2_000);
  expect(flushed).toHaveLength(1);
});

it("treats a 4001 close as a revoked sign-in: reported once, never retried", () => {
  const signedOut = vi.fn();
  const stopSignedOut = onSignedOut(signedOut);
  vi.useFakeTimers();
  vi.stubGlobal("window", { location: { href: "https://dolly.example/issues" } });
  vi.stubGlobal("WebSocket", Socket);
  const close = vi.fn();
  const stop = watchProjects(vi.fn(), vi.fn(), (code) => close(code));

  Socket.instances[0].onclose!({ code: 4001 });

  expect(signedOut).toHaveBeenCalledTimes(1);
  // The caller still sees the close, so it can hide the feed it was reading.
  expect(close).toHaveBeenCalledWith(4001);
  vi.advanceTimersByTime(60_000);
  expect(Socket.instances).toHaveLength(1);

  stopSignedOut();
  stop();
});
