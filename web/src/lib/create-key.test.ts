import { expect, it } from "vite-plus/test";
import { SessionStartKey } from "./create-key";

/**
 * The composer's create key: one key per composed request, kept across a retry, replaced when the
 * request changes or once it has been answered. The behaviour a lost `POST /sessions` response
 * depends on — the retry is the same session, a different request never is.
 */

/** A key source that names each key it mints, so a test can see which one was sent. */
function counter() {
  let minted = 0;

  return () => `key-${(minted += 1)}`;
}

it("keeps one key while the composed request is unchanged", () => {
  const keys = new SessionStartKey(counter());

  expect(keys.for('{"model":"a"}')).toBe("key-1");
  // The same request again — the retry after a lost response — is the same session.
  expect(keys.for('{"model":"a"}')).toBe("key-1");
});

it("mints a new key when the composed request changes", () => {
  const keys = new SessionStartKey(counter());

  expect(keys.for('{"model":"a"}')).toBe("key-1");
  expect(keys.for('{"model":"b"}')).toBe("key-2");
  expect(keys.for('{"model":"b"}')).toBe("key-2");
  expect(keys.for('{"model":"a"}')).toBe("key-3");
});

it("drops the key once the request has been answered", () => {
  const keys = new SessionStartKey(counter());

  expect(keys.for('{"model":"a"}')).toBe("key-1");

  keys.succeeded();

  // A later start is a new request, even if it happens to be composed the same way.
  expect(keys.for('{"model":"a"}')).toBe("key-2");
});
