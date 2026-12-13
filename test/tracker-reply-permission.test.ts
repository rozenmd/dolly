import { env } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";
import { projectObjectName } from "../src/projects";
import { mintPublicId, sessionObjectName } from "../src/session-id";

it("rejects trackerReply RPC on a session object", async () => {
  const input = { project: projectObjectName("ZZZ"), issue: 1, comment: 1 };
  const session = env.AGENT.getByName(sessionObjectName(mintPublicId()));

  await expect(env.AGENT.getByName("owner").trackerReply(input)).resolves.toEqual({
    checked: true,
  });
  const refused = async () => await session.trackerReply(input);
  await expect(refused()).rejects.toThrow("owner only");
});
