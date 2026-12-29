import { env } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import {
  capturePreview,
  elementExpression,
  PreviewCdp,
  type CdpParams,
  type CdpResult,
} from "../src/browser-preview";
import { DESKTOP_POINTER_SHIM } from "../src/desktop-pointer";
import { GuidanceError } from "../src/guidance";
import { PREVIEW_SOCKET_ERROR_BINDING, previewSocketShim } from "../src/preview-socket";
import { resolveAttachments } from "../src/images";

class BrowserSocket extends EventTarget {
  commands: { id: number; method: string; params: CdpParams; sessionId?: string }[] = [];

  navigationEvents: { method: string; params: object }[] = [];
  fail?: string;

  evaluations: CdpResult[] = [{ result: { value: { ready: true } } }];
  navigation: CdpResult = {};

  evaluateErrors: string[] = [];

  evaluate?: (expression: string) => CdpResult | undefined;
  accept = vi.fn();
  close = vi.fn();
  result(method: string, params: CdpParams) {
    if (method === "Page.captureScreenshot") return { data: btoa("png bytes") };

    if (method === "Page.navigate") return this.navigation;

    if (method !== "Runtime.evaluate") return {};
    const answer = this.evaluate?.(params.expression ?? "");

    if (answer) return answer;

    return this.evaluations.length > 1 ? this.evaluations.shift() : this.evaluations[0];
  }

  send(data: string) {
    const command = JSON.parse(data);
    this.commands.push(command);
    queueMicrotask(() => {
      this.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            id: command.id,
            ...(command.method === this.fail
              ? { error: { message: "deliberate failure" } }
              : command.method === "Runtime.evaluate" && this.evaluateErrors.length
                ? { error: { message: this.evaluateErrors.shift() } }
                : { result: this.result(command.method, command.params) }),
          }),
        }),
      );

      if (command.method === "Page.navigate")
        for (const event of [...this.navigationEvents, { method: "Page.loadEventFired" }])
          this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
    });
  }
}

function browserBindingMock(value: Pick<BrowserRun, "acquire">) {
  // SAFETY: The fixture supplies every BrowserRun method exercised by capturePreview.
  return value as BrowserRun;
}

function fixture(fail?: string, configure: (socket: BrowserSocket) => void = () => {}) {
  const socket = new BrowserSocket();
  socket.fail = fail;
  configure(socket);

  const browser = {
    acquire: vi.fn(async () => ({ sessionId: "session" })),
    connectSession: vi.fn(async () => ({
      webSocket: { fetch: async () => ({ webSocket: socket }) },
    })),
    devtools: { newTarget: vi.fn(async () => ({ id: "page" })) },
    closeSession: vi.fn(async () => "closed"),
  };

  const bindings = { BROWSER: browserBindingMock(browser), SCREENSHOTS: env.SCREENSHOTS };

  return { socket, browser, bindings };
}

it("routes the browser privately, captures at the requested viewport, and persists only an R2 reference", async () => {
  const { browser, socket, bindings } = fixture();
  // SAFETY: Only identity is tested; the mocked BrowserRun never calls this Fetcher.
  const outbound = {} as Fetcher;

  const result = await capturePreview(bindings, outbound, "one.test", {
    action: "screenshot",
    path: "/hello",
    width: 800,
    height: 600,
    waitFor: "main",
  });

  expect(browser.acquire).toHaveBeenCalledWith({
    keepAlive: 60000,
    outboundByHost: { "one.test": outbound },
    guardrails: { allowedDomains: [] },
  });
  expect(socket.commands).toContainEqual(
    expect.objectContaining({
      method: "Page.navigate",
      params: { url: "http://one.test/hello" },
    }),
  );
  expect(socket.commands).toContainEqual(
    expect.objectContaining({
      method: "Emulation.setDeviceMetricsOverride",
      params: { width: 800, height: 600, deviceScaleFactor: 1, mobile: false },
    }),
  );
  const image = result.output.find((block) => block.type === "image");
  expect(image?.data).toMatch(/^r2:\/\/screenshots\/png\/[a-f0-9]{64}$/);
  expect(JSON.stringify(result)).not.toContain(btoa("png bytes"));

  const [message] = await resolveAttachments(bindings.SCREENSHOTS, [
    {
      role: "toolResult",
      toolCallId: "capture",
      toolName: "preview",
      content: result.output,
      isError: false,
      timestamp: 1,
    },
  ]);

  expect(message.content).toContainEqual({
    type: "image",
    mimeType: "image/png",
    data: btoa("png bytes"),
  });
  expect(socket.close).toHaveBeenCalledOnce();
  expect(browser.closeSession).toHaveBeenCalledWith("session");
});

it("reports a mouse for desktop screenshots, and nothing for a phone-width one", async () => {
  const { socket, bindings } = fixture();

  // SAFETY: Only identity is tested; the mocked BrowserRun never calls this Fetcher.
  const outbound = {} as Fetcher;
  await capturePreview(bindings, outbound, "one.test", {
    action: "screenshot",
    width: 761,
    height: 900,
  });

  const pointer = (commands: { method: string; params: CdpParams }[]) =>
    commands.filter(
      (command) =>
        command.method === "Page.addScriptToEvaluateOnNewDocument" &&
        command.params.source?.includes("matchMedia"),
    );

  const [desktop] = pointer(socket.commands);
  expect(desktop?.params.source).toBe(DESKTOP_POINTER_SHIM);

  const shimAt = socket.commands.findIndex(
    (command) => command.method === "Page.addScriptToEvaluateOnNewDocument",
  );

  const navigateAt = socket.commands.findIndex((command) => command.method === "Page.navigate");

  expect(shimAt).toBeLessThan(navigateAt);

  const phone = fixture();
  await capturePreview(phone.bindings, outbound, "one.test", {
    action: "screenshot",
    width: 760,
    scale: 2,
    height: 844,
  });

  expect(pointer(phone.socket.commands)).toHaveLength(0);
});

it("closes the browser even when screenshot capture fails", async () => {
  const { browser, socket, bindings } = fixture("Page.captureScreenshot");
  // SAFETY: Only identity is tested; the mocked BrowserRun never calls this Fetcher.
  const outbound = {} as Fetcher;
  await expect(
    capturePreview(bindings, outbound, "one.test", { action: "screenshot" }),
  ).rejects.toThrow("deliberate failure");
  expect(socket.close).toHaveBeenCalledOnce();
  expect(browser.closeSession).toHaveBeenCalledWith("session");
});

it("closes acquired sessions when the CDP upgrade fails", async () => {
  const { browser, bindings } = fixture();
  browser.connectSession.mockRejectedValueOnce(new Error("upgrade failed"));
  // SAFETY: Only identity is tested; the mocked BrowserRun never calls this Fetcher.
  const outbound = {} as Fetcher;
  await expect(
    capturePreview(bindings, outbound, "one.test", { action: "screenshot" }),
  ).rejects.toThrow("upgrade failed");
  expect(browser.closeSession).toHaveBeenCalledWith("session");
});

it("rejects pending CDP commands when the connection closes", async () => {
  const socket = new BrowserSocket();
  socket.send = () => {};

  const pending = new PreviewCdp(socket).send("Page.enable");
  socket.dispatchEvent(new Event("close"));
  await expect(pending).rejects.toThrow("connection closed");
});

// SAFETY: Only identity is tested; the mocked BrowserRun never calls this Fetcher.
const unusedOutbound = {} as Fetcher;

const newTargetError = (status: number) =>
  Object.assign(new Error(`Failed to create new tab: ${status}`), { name: "BrowserBindingError" });

it("reacquires a fresh session after a new-target 410 and navigates and runs actions exactly once", async () => {
  const { browser, socket, bindings } = fixture();
  const order: string[] = [];
  browser.devtools.newTarget.mockRejectedValueOnce(newTargetError(410));
  browser.acquire.mockResolvedValueOnce({ sessionId: "stale" }).mockImplementationOnce(async () => {
    order.push("acquire fresh browser");

    return { sessionId: "session" };
  });
  browser.closeSession.mockImplementationOnce(async () => {
    await Promise.resolve();
    order.push("stale close complete");

    return "closed";
  });

  const result = await capturePreview(
    bindings,
    unusedOutbound,
    "one.test",
    { action: "screenshot", path: "/hello", actions: [{ press: "Enter" }] },
    ["api.example.com"],
    { key: "key-1", hostname: "ingress.example.com" },
  );

  const options = {
    keepAlive: 60_000,
    outboundByHost: { "one.test": unusedOutbound },
    guardrails: { allowedDomains: ["api.example.com", "ingress.example.com"] },
  };

  expect(order).toEqual(["stale close complete", "acquire fresh browser"]);
  expect(browser.acquire.mock.calls).toEqual([[options], [options]]);
  expect(browser.devtools.newTarget.mock.calls).toEqual([
    ["stale", "about:blank"],
    ["session", "about:blank"],
  ]);
  expect(browser.closeSession.mock.calls).toEqual([["stale"], ["session"]]);
  expect(browser.connectSession.mock.calls).toEqual([["session", { targetId: "page" }]]);
  expect(
    socket.commands.filter(({ method }) => method === "Page.navigate").map(({ params }) => params),
  ).toEqual([{ url: "http://one.test/hello" }]);
  expect(
    socket.commands
      .filter(({ method }) => method === "Input.dispatchKeyEvent")
      .map(({ params }) => [params.type, params.key]),
  ).toEqual([
    ["keyDown", "Enter"],
    ["keyUp", "Enter"],
  ]);
  expect(result.output.some((block) => block.type === "image")).toBe(true);
});

it("stops after two new-target 410s and propagates the retry's binding error unchanged", async () => {
  const { browser, bindings } = fixture();
  const error = newTargetError(410);
  browser.devtools.newTarget
    .mockRejectedValueOnce(newTargetError(410))
    .mockRejectedValueOnce(error);
  browser.acquire.mockResolvedValueOnce({ sessionId: "stale" });

  await expect(
    capturePreview(bindings, unusedOutbound, "one.test", { action: "screenshot" }),
  ).rejects.toBe(error);
  expect(browser.acquire).toHaveBeenCalledTimes(2);
  expect(browser.devtools.newTarget).toHaveBeenCalledTimes(2);
  expect(browser.closeSession.mock.calls).toEqual([["stale"], ["session"]]);
  expect(browser.connectSession).not.toHaveBeenCalled();
});

it("does not retry a non-410 new-target error", async () => {
  const { browser, bindings } = fixture();
  const error = newTargetError(500);
  browser.devtools.newTarget.mockRejectedValueOnce(error);

  await expect(
    capturePreview(bindings, unusedOutbound, "one.test", { action: "screenshot" }),
  ).rejects.toBe(error);
  expect(browser.acquire).toHaveBeenCalledOnce();
  expect(browser.devtools.newTarget).toHaveBeenCalledOnce();
  expect(browser.closeSession).toHaveBeenCalledExactlyOnceWith("session");
  expect(browser.connectSession).not.toHaveBeenCalled();
});

it("still retries and reports the new-target error if closing either failed session rejects", async () => {
  const { browser, bindings } = fixture();
  const error = newTargetError(500);
  browser.devtools.newTarget
    .mockRejectedValueOnce(newTargetError(410))
    .mockRejectedValueOnce(error);
  browser.acquire.mockResolvedValueOnce({ sessionId: "stale" });
  browser.closeSession.mockRejectedValue(new Error("close failed"));

  await expect(
    capturePreview(bindings, unusedOutbound, "one.test", { action: "screenshot" }),
  ).rejects.toBe(error);
  expect(browser.acquire).toHaveBeenCalledTimes(2);
  expect(browser.closeSession.mock.calls).toEqual([["stale"], ["session"]]);
});

it("does not reacquire or navigate when cancelled during stale-session cleanup", async () => {
  const { browser, socket, bindings } = fixture();
  const abort = new AbortController();
  const cancelled = new DOMException("Screenshot cancelled", "AbortError");
  browser.devtools.newTarget.mockRejectedValueOnce(newTargetError(410));
  browser.closeSession.mockImplementationOnce(async () => {
    abort.abort(cancelled);

    return "closed";
  });

  await expect(
    capturePreview(
      bindings,
      unusedOutbound,
      "one.test",
      { action: "screenshot" },
      [],
      undefined,
      abort.signal,
    ),
  ).rejects.toBe(cancelled);
  expect(browser.acquire).toHaveBeenCalledOnce();
  expect(browser.closeSession).toHaveBeenCalledExactlyOnceWith("session");
  expect(browser.devtools.newTarget).toHaveBeenCalledOnce();
  expect(browser.connectSession).not.toHaveBeenCalled();
  expect(socket.commands).toEqual([]);
});

it("closes the fresh session without creating a tab when cancelled during its acquisition", async () => {
  const { browser, socket, bindings } = fixture();
  const abort = new AbortController();
  const cancelled = new DOMException("Screenshot cancelled", "AbortError");
  browser.devtools.newTarget.mockRejectedValueOnce(newTargetError(410));
  browser.acquire.mockResolvedValueOnce({ sessionId: "stale" }).mockImplementationOnce(async () => {
    abort.abort(cancelled);

    return { sessionId: "session" };
  });

  await expect(
    capturePreview(
      bindings,
      unusedOutbound,
      "one.test",
      { action: "screenshot" },
      [],
      undefined,
      abort.signal,
    ),
  ).rejects.toBe(cancelled);
  expect(browser.acquire).toHaveBeenCalledTimes(2);
  expect(browser.closeSession.mock.calls).toEqual([["stale"], ["session"]]);
  expect(browser.devtools.newTarget).toHaveBeenCalledExactlyOnceWith("stale", "about:blank");
  expect(browser.connectSession).not.toHaveBeenCalled();
  expect(socket.commands).toEqual([]);
});

it("says when the page loaded but the waitFor selector never appeared", async () => {
  const { socket, browser, bindings } = fixture(undefined, (socket) => {
    socket.evaluations = [
      {
        result: {
          value: {
            ready: false,
            selectorFound: false,
            readyState: "complete",
            url: "http://one.test/login?next=%2Fdashboard",
            title: "Sign in",
            text: "Sign in to continue",
          },
        },
      },
    ];
  });

  await expect(
    capturePreview(bindings, unusedOutbound, "one.test", {
      action: "screenshot",
      path: "/dashboard",
      waitFor: "#chart",
    }),
  ).rejects.toThrow(
    'The page at http://one.test/login?next=%2Fdashboard (requested http://one.test/dashboard) loaded, but waitFor selector "#chart" did not appear within 15 seconds; check the selector, or the path if the page redirected or shows an error. Title: "Sign in". Page text starts: "Sign in to continue".',
  );
  expect(socket.commands.map((command) => command.method)).not.toContain("Page.captureScreenshot");
  expect(browser.closeSession).toHaveBeenCalledWith("session");
});

it("marks a missing or invalid selector as guidance, and a page that never loaded as a failure", async () => {
  type Readiness = {
    ready: false;
    readyState: string;
    url: string;
    selectorFound?: boolean;
    invalidSelector?: boolean;
  };

  const failure = async (value: Readiness, waitFor?: string) => {
    const { bindings } = fixture(undefined, (socket) => {
      socket.evaluations = [{ result: { value } }];
    });

    return capturePreview(bindings, unusedOutbound, "one.test", {
      action: "screenshot",
      waitFor,
    }).then(
      () => undefined,
      (error: Error) => error,
    );
  };

  for (const [value, waitFor] of [
    [{ ready: false, selectorFound: false, readyState: "complete", url: "http://one.test/" }, "#a"],
    [
      { ready: false, invalidSelector: true, readyState: "complete", url: "http://one.test/" },
      "a[",
    ],
  ] as const) {
    const error = await failure(value, waitFor);
    expect(error).toBeInstanceOf(GuidanceError);
    expect(error).toMatchObject({ code: "selector_missing" });
  }

  const never = await failure({ ready: false, readyState: "loading", url: "http://one.test/" });
  expect(never).toBeInstanceOf(Error);
  expect(never).not.toBeInstanceOf(GuidanceError);
});

it("says when the page never finished loading", async () => {
  const { bindings } = fixture(undefined, (socket) => {
    socket.evaluations = [
      { result: { value: { ready: false, readyState: "interactive", url: "http://one.test/" } } },
    ];
  });

  await expect(
    capturePreview(bindings, unusedOutbound, "one.test", { action: "screenshot" }),
  ).rejects.toThrow(
    'The page at http://one.test/ started loading but never finished (document.readyState is "interactive" after 15 seconds)',
  );
});

it("reports an invalid waitFor selector as such", async () => {
  const { bindings } = fixture(undefined, (socket) => {
    socket.evaluations = [
      {
        result: {
          value: {
            ready: false,
            invalidSelector: true,
            readyState: "complete",
            url: "http://one.test/",
          },
        },
      },
    ];
  });

  await expect(
    capturePreview(bindings, unusedOutbound, "one.test", { action: "screenshot", waitFor: "div[" }),
  ).rejects.toThrow(
    'waitFor "div[" is not a valid CSS selector; the page at http://one.test/ loaded.',
  );
});

it("checks the new document again after a client-side redirect destroys the old one", async () => {
  const { socket, bindings } = fixture(undefined, (socket) => {
    socket.evaluations = [
      {
        exceptionDetails: {
          text: "Uncaught",
          exception: { description: "Execution context was destroyed." },
        },
      },
      { result: { value: { ready: true } } },
    ];
  });

  const result = await capturePreview(bindings, unusedOutbound, "one.test", {
    action: "screenshot",
  });

  expect(result.output.some((block) => block.type === "image")).toBe(true);
  expect(socket.commands.filter((command) => command.method === "Runtime.evaluate")).toHaveLength(
    2,
  );
});

it("names a redirect loop after repeated destroyed contexts", async () => {
  const { bindings } = fixture(undefined, (socket) => {
    socket.evaluations = [
      {
        exceptionDetails: {
          exception: { description: "Execution context was destroyed.\n  at x" },
        },
      },
    ];
  });

  await expect(
    capturePreview(bindings, unusedOutbound, "one.test", { action: "screenshot" }),
  ).rejects.toThrow(
    "The page at http://one.test/ loaded but kept navigating during the readiness check (a client-side redirect or reload loop?): Execution context was destroyed.",
  );
});

it("says when navigation failed, so the page never loaded", async () => {
  const { bindings } = fixture(undefined, (socket) => {
    socket.navigation = { errorText: "net::ERR_CONNECTION_REFUSED" };
  });

  await expect(
    capturePreview(bindings, unusedOutbound, "one.test", { action: "screenshot", path: "/x" }),
  ).rejects.toThrow(
    "Preview navigation to http://one.test/x failed: net::ERR_CONNECTION_REFUSED; the page never loaded",
  );
});

it("retries when Chrome rejects the readiness check because the page navigated", async () => {
  const { socket, bindings } = fixture(undefined, (socket) => {
    socket.evaluateErrors = ["Inspected target navigated or closed"];
  });

  const result = await capturePreview(bindings, unusedOutbound, "one.test", {
    action: "screenshot",
  });

  expect(result.output.some((block) => block.type === "image")).toBe(true);
  expect(socket.commands.filter((command) => command.method === "Runtime.evaluate")).toHaveLength(
    2,
  );
});

function elements(state: (selector: string, mode: string) => object) {
  return (expression: string) => {
    const lookup = /const selector = ("(?:[^"\\]|\\.)*");\s*const mode = "(\w+)"/.exec(expression);

    if (!lookup)
      return { result: { value: expression.includes("readyState") ? { ready: true } : true } };

    return { result: { value: state(JSON.parse(lookup[1]), lookup[2]) } };
  };
}

it("runs click, type, press, waitFor and wait actions through CDP before a retina capture", async () => {
  const { socket, bindings } = fixture(undefined, (socket) => {
    socket.evaluate = elements((selector) => ({
      ok: true,
      x: selector === "#menu" ? 40 : 10,
      y: 20,
    }));
  });

  const result = await capturePreview(bindings, unusedOutbound, "one.test", {
    action: "screenshot",
    width: 390,
    height: 844,
    scale: 2,
    actions: [
      { click: "#menu" },
      { waitFor: "[role=menu]" },
      { type: { selector: "input[name=q]", text: "hello" } },
      { press: "Enter" },
      { press: "a" },
      { wait: 50 },
    ],
  });

  expect(socket.commands).toContainEqual(
    expect.objectContaining({
      method: "Emulation.setDeviceMetricsOverride",
      params: { width: 390, height: 844, deviceScaleFactor: 2, mobile: false },
    }),
  );

  const input = socket.commands
    .filter((command) => command.method.startsWith("Input."))
    .map((command) => [command.method, command.params]);

  expect(input).toEqual([
    ["Input.dispatchMouseEvent", { type: "mouseMoved", x: 40, y: 20 }],
    [
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x: 40, y: 20, button: "left", clickCount: 1 },
    ],
    [
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x: 40, y: 20, button: "left", clickCount: 1 },
    ],
    ["Input.insertText", { text: "hello" }],
    [
      "Input.dispatchKeyEvent",
      {
        type: "keyDown",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        text: "\r",
        unmodifiedText: "\r",
      },
    ],
    [
      "Input.dispatchKeyEvent",
      { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 },
    ],
    [
      "Input.dispatchKeyEvent",
      {
        type: "keyDown",
        key: "a",
        code: "KeyA",
        windowsVirtualKeyCode: 65,
        text: "a",
        unmodifiedText: "a",
      },
    ],
    [
      "Input.dispatchKeyEvent",
      { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65 },
    ],
  ]);

  const methods = socket.commands.map((command) => command.method);
  expect(methods.lastIndexOf("Input.dispatchKeyEvent")).toBeLessThan(
    methods.indexOf("Page.captureScreenshot"),
  );
  const [text] = result.output;
  expect(text.type === "text" && JSON.parse(text.text)).toMatchObject({ scale: 2, actions: 6 });
});

it("names the failed action and why, and takes no screenshot", async () => {
  const { socket, browser, bindings } = fixture(undefined, (socket) => {
    socket.evaluate = elements((selector) =>
      selector === "#open"
        ? { ok: true, x: 1, y: 1 }
        : {
            ok: false,
            reason:
              "the matching element <button#save> is not clickable: <div#overlay> covers its centre",
          },
    );
  });

  await expect(
    capturePreview(bindings, unusedOutbound, "one.test", {
      action: "screenshot",
      actions: [{ click: "#open" }, { click: "#save" }, { press: "Escape" }],
    }),
  ).rejects.toThrow(
    'Screenshot action 2 of 3 (click "#save") failed: the matching element <button#save> is not clickable: <div#overlay> covers its centre (after waiting up to 5 seconds). No screenshot was taken; action 1 ran.',
  );
  const methods = socket.commands.map((command) => command.method);
  expect(methods).not.toContain("Page.captureScreenshot");
  expect(methods).not.toContain("Input.dispatchKeyEvent");
  expect(browser.closeSession).toHaveBeenCalledWith("session");
});

it("embeds action selectors in page scripts as data", () => {
  const expression = elementExpression('a"); alert(1); ("', "click", 5000);
  expect(expression).toContain(JSON.stringify('a"); alert(1); ("'));
});

const SOCKET_EVENTS = [
  {
    method: "Target.attachedToTarget",
    params: { sessionId: "worker-1", targetInfo: { type: "worker" }, waitingForDebugger: true },
  },
  {
    method: "Target.attachedToTarget",
    params: { sessionId: "frame-1", targetInfo: { type: "iframe" }, waitingForDebugger: true },
  },
  {
    method: "Runtime.bindingCalled",
    params: {
      name: PREVIEW_SOCKET_ERROR_BINDING,
      payload: "Dolly preview: ws://one.test:5173/ cannot reach the dev server",
    },
  },
  { method: "Runtime.bindingCalled", params: { name: "pageOwnBinding", payload: "ignored" } },
];

it("routes the page's WebSockets: the shim runs before page and worker scripts, the ingress host is allowed, and unroutable sockets are reported", async () => {
  const { browser, socket, bindings } = fixture(undefined, (socket) => {
    socket.navigationEvents = SOCKET_EVENTS;
  });

  const result = await capturePreview(
    bindings,
    unusedOutbound,
    "one.test",
    { action: "screenshot" },
    ["api.example.com"],
    { key: "key-1", hostname: "dolly-ingress.example.workers.dev" },
  );

  expect(browser.acquire).toHaveBeenCalledWith(
    expect.objectContaining({
      guardrails: { allowedDomains: ["api.example.com", "dolly-ingress.example.workers.dev"] },
    }),
  );
  const shim = previewSocketShim("one.test", "key-1");
  const methods = socket.commands.map((command) => command.method);

  expect(methods.indexOf("Page.addScriptToEvaluateOnNewDocument")).toBeLessThan(
    methods.indexOf("Page.navigate"),
  );
  expect(socket.commands).toContainEqual(
    expect.objectContaining({
      method: "Page.addScriptToEvaluateOnNewDocument",
      params: { source: shim },
    }),
  );
  expect(
    socket.commands.find(
      (command) => command.method === "Target.setAutoAttach" && !command.sessionId,
    )?.params,
  ).toEqual({ autoAttach: true, waitForDebuggerOnStart: true, flatten: true });

  const worker = socket.commands
    .filter((command) => command.sessionId === "worker-1")
    .map((command) => command.method);

  expect(worker).toEqual([
    "Runtime.enable",
    "Runtime.addBinding",
    "Target.setAutoAttach",
    "Runtime.evaluate",
    "Runtime.runIfWaitingForDebugger",
  ]);
  expect(socket.commands).toContainEqual(
    expect.objectContaining({ sessionId: "worker-1", params: { expression: shim } }),
  );
  expect(
    socket.commands
      .filter((command) => command.sessionId === "frame-1")
      .map((command) => command.method),
  ).toEqual(["Runtime.runIfWaitingForDebugger"]);

  const text = result.output.find((block) => block.type === "text");
  expect(JSON.parse(text?.text ?? "{}").webSocketErrors).toEqual([
    "Dolly preview: ws://one.test:5173/ cannot reach the dev server",
  ]);
});

it("names the WebSockets that failed when the page never showed its waitFor selector", async () => {
  const { bindings } = fixture(undefined, (socket) => {
    socket.navigationEvents = SOCKET_EVENTS;
    socket.evaluations = [
      { result: { value: { ready: false, selectorFound: false, readyState: "complete" } } },
    ];
  });

  const failure = capturePreview(
    bindings,
    unusedOutbound,
    "one.test",
    { action: "screenshot", waitFor: ".message" },
    [],
    { key: "key-1" },
  );

  await expect(failure).rejects.toBeInstanceOf(GuidanceError);
  await expect(failure).rejects.toThrow(
    "The page's WebSockets also failed: Dolly preview: ws://one.test:5173/ cannot reach the dev server",
  );
});
