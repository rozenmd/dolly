import { expect, it } from "vite-plus/test";
import { SlackChiefThreads } from "../src/slack-chief";

/**
 * A document as version 1 stored it. `origins` held the live threads of a source (a list of
 * `channel:threadTs` keys), while `carried` already had the shape version 2 reads: a thread whose
 * run ended with no text, and the messages still waiting for its direct reply.
 */
const versionOne = {
  threads: {
    "C1:1700000000.0001": { channel: "C1", threadTs: "1700000000.0001", at: 1_700_000_000_000 },
  },
  events: { "C1:1700000000.0001.0002": 1_700_000_000_000 },
  origins: {
    "session:42": { threads: ["C1:1700000000.0001"], at: 1_700_000_000_000, child: true },
  },
  replied: { "answer:C1:1700000000.0001": 1_700_000_000_000 },
  carried: {
    "C1:1700000000.0003": {
      channel: "C1",
      threadTs: "1700000000.0003",
      messages: ["1700000000.0004"],
      at: 1_700_000_000_000,
    },
  },
};

const migrate = SlackChiefThreads.definition.migrate;

if (!migrate) throw new Error("SlackChiefThreads must migrate its version 1 document");

it("migrates version 1 by dropping the old links, keeping everything else", () => {
  expect(SlackChiefThreads.definition.version).toBe(2);

  expect(migrate(versionOne, 1)).toEqual({ ...versionOne, origins: {} });
});

it("is harmless to migrate twice", () => {
  const twice = migrate(migrate(versionOne, 1), 1);

  expect(twice.origins).toEqual({});
  expect(twice.carried).toEqual(versionOne.carried);
  expect(twice.threads).toEqual(versionOne.threads);
});
