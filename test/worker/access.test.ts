import { SELF } from "cloudflare:test";
import { expect, it } from "vite-plus/test";

it("requires Cloudflare Access for the page, assets, and API even with a session cookie", async () => {
  for (const path of [
    "/",
    "/assets/missing.js",
    "/api/auth/chatgpt",
    "/unknown",
    "/api/setup/github/callback",
    `/api/setup/github/${"a".repeat(43)}`,
  ]) {
    const response = await SELF.fetch(`https://worker${path}`, {
      headers: { Cookie: "__Host-dolly-session=test-session-token" },
    });

    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "Cloudflare Access authentication required" });
  }
});

it("refuses access to the instruction editor without Cloudflare Access", async () => {
  const response = await SELF.fetch("https://worker/api/instructions", {
    headers: { Cookie: "__Host-dolly-session=test-session-token" },
  });

  expect(response.status).toBe(403);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ error: "Cloudflare Access authentication required" });
});

it.each([
  { action: "read", kind: "instructions" },
  { action: "apply", kind: "instructions" },
  { action: "dismiss", kind: "instructions" },
  { action: "read", kind: "connection" },
  { action: "apply", kind: "connection" },
  { action: "dismiss", kind: "connection" },
])("requires Cloudflare Access to $action a $kind proposal", async ({ action, kind }) => {
  const response = await SELF.fetch("https://worker/api/sessions/synthetic", {
    method: "PUT",
    headers: {
      Cookie: "__Host-dolly-session=test-session-token",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      proposal:
        action === "read"
          ? { action, kind }
          : {
              action,
              kind,
              id: "6cf0a255-70ab-4417-9a1a-61746a942a31",
              text: kind === "connection" ? "https://mcp.example/mcp" : "Synthetic text",
            },
    }),
  });

  expect(response.status).toBe(401);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ error: "Cloudflare Access authentication required" });
});
