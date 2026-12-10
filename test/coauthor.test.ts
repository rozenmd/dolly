import { expect, it } from "vite-plus/test";
import { COAUTHOR_RETRY_MS, CoauthorIdentity } from "../src/git-identity";

const identity = { name: "example", email: "42+example@users.noreply.github.com" };

it("keeps a claimed identity without asking owner again", async () => {
  const coauthor = new CoauthorIdentity(() => 0);
  let calls = 0;

  const load = async () => {
    calls += 1;

    return identity;
  };

  expect(await coauthor.read(load)).toEqual(identity);
  expect(await coauthor.read(load)).toEqual(identity);
  expect(calls).toBe(1);
});

it("retries a null identity only after the window, then keeps the claim", async () => {
  let now = 0;
  let calls = 0;
  const coauthor = new CoauthorIdentity(() => now);

  const load = async () => {
    calls += 1;

    return calls === 1 ? null : identity;
  };

  expect(await coauthor.read(load)).toBeNull();
  now = COAUTHOR_RETRY_MS - 1;
  expect(await coauthor.read(load)).toBeNull();
  expect(calls).toBe(1);

  now = COAUTHOR_RETRY_MS;
  expect(await coauthor.read(load)).toEqual(identity);
  expect(calls).toBe(2);

  // The claim never expires, whatever the clock says afterwards.
  now = COAUTHOR_RETRY_MS * 100;
  expect(await coauthor.read(load)).toEqual(identity);
  expect(calls).toBe(2);
});

it("does not cache a failed load, and shares one call between concurrent reads", async () => {
  const coauthor = new CoauthorIdentity(() => 0);
  const failure = new Error("owner unavailable");
  let calls = 0;

  const load = async () => {
    calls += 1;

    if (calls === 1) throw failure;

    return identity;
  };

  await expect(coauthor.read(load)).rejects.toBe(failure);

  const [first, second] = await Promise.all([coauthor.read(load), coauthor.read(load)]);

  expect([first, second]).toEqual([identity, identity]);
  expect(calls).toBe(2);
});
