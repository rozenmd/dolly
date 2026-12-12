import { expect, it } from "vite-plus/test";
import { SessionStartKey } from "./create-key";

function counter() {
  let minted = 0;

  return () => `key-${(minted += 1)}`;
}

it("keeps one key while the composed request is unchanged", () => {
  const keys = new SessionStartKey(counter());

  expect(keys.for('{"model":"a"}')).toBe("key-1");
                                                                                    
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

  expect(keys.for('{"model":"a"}')).toBe("key-2");
});
