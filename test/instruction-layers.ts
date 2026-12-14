import { SELF } from "cloudflare:test";
import { expect } from "vite-plus/test";
import type { InstructionSection } from "../src/instruction-context";
import { headers } from "./session";

export async function expectInstructionLayers(
  id: string,
  body: string,
  fixed: string,
  defaults: string,
  advice: string,
) {
  const response = await SELF.fetch(`https://worker/api/instructions/effective?session=${id}`, {
    headers,
  });

  expect(response.status).toBe(200);
  const effective = await response.json<{ status: string; sections: InstructionSection[] }>();
  expect(effective.status).toBe("applied");
  const mandatory = effective.sections.find((entry) => entry.label === fixed);
  const exposed = effective.sections.find((entry) => entry.label === defaults);

  expect(mandatory).toMatchObject({ source: "mandatory", status: "included", editable: false });
  expect(mandatory?.text).not.toContain(advice);
  expect(exposed).toMatchObject({
    source: "defaults",
    status: "included",
    editable: false,
    reason: expect.stringContaining("AGENTS and CREW"),
  });
  expect(exposed?.text).toContain(advice);
  expect(effective.sections.find((entry) => entry.label === "owner-file-privacy")).toMatchObject({
    source: "mandatory",
    status: "included",
    editable: false,
  });

  const fixedTag = `<${fixed}>`;
  const defaultsTag = `<${defaults}>`;
  expect(body).toContain(fixedTag);
  expect(body).toContain(defaultsTag);
  expect(body.indexOf("<owner-file-privacy>")).toBeGreaterThanOrEqual(0);
  expect(body.indexOf(fixedTag)).toBeLessThan(body.indexOf(defaultsTag));
  expect(body.indexOf(advice)).toBeGreaterThan(body.indexOf(defaultsTag));
  expect(body.indexOf(advice)).toBeLessThan(body.indexOf(`</${defaults}>`));
  expect(body.split(advice)).toHaveLength(2);

  for (const recommendation of [
    "instead of guessing a delay after spawn_task or send_to_session",
    "use a CI wait instead of sleeping or polling",
    "End your turn after opening a pull request",
  ]) {
    expect(exposed?.text).toContain(recommendation);
    expect(body.split(recommendation)).toHaveLength(2);
  }

  expect(body).not.toContain("so just end your turn");
  expect(body).not.toContain("use it instead of sleep or polling after pushing");
  expect(body).not.toContain("so use it after spawn_task or send_to_session");
}
