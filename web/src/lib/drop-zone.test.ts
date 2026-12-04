import { describe, expect, it } from "vite-plus/test";
import { carriesFiles, leftWindow } from "./drop-zone";

describe("window file drop", () => {
  it("only treats a drag as files when its types say Files", () => {
    expect(carriesFiles(["Files"])).toBe(true);
    expect(carriesFiles(["text/plain"])).toBe(false);
    expect(carriesFiles(["text/uri-list", "text/html"])).toBe(false);
    expect(carriesFiles([])).toBe(false);
    expect(carriesFiles(undefined)).toBe(false);
  });

  it("keeps the overlay for moves between elements inside the window", () => {
    expect(leftWindow(new EventTarget(), 720, 450, 1440, 900)).toBe(false);
    expect(leftWindow(new EventTarget(), 1, 1, 1440, 900)).toBe(false);
    expect(leftWindow(new EventTarget(), 1439, 899, 1440, 900)).toBe(false);
  });

  it("treats no related element or a pointer outside the viewport as leaving", () => {
    expect(leftWindow(null, 720, 450, 1440, 900)).toBe(true);
    expect(leftWindow(new EventTarget(), 0, 450, 1440, 900)).toBe(true);
    expect(leftWindow(new EventTarget(), 720, 0, 1440, 900)).toBe(true);
    expect(leftWindow(new EventTarget(), 1440, 450, 1440, 900)).toBe(true);
    expect(leftWindow(new EventTarget(), 720, 900, 1440, 900)).toBe(true);
    expect(leftWindow(new EventTarget(), -1, 450, 1440, 900)).toBe(true);
  });
});
