import { describe, expect, it } from "vitest";
import { clipHint } from "./clip-hint";

const width = (s: string) => s.length * 10;

describe("clipHint", () => {
  it("keeps a hint that fits", () => {
    expect(clipHint("Message Lyra", 200, width)).toBe("Message Lyra");
  });
  it("ends in an ellipsis when it does not fit", () => {
    expect(clipHint("Message Lyra, or type @ to ask another bot", 200, width)).toBe("Message Lyra, or ty…");
  });
  it("does not clip before the box is measured", () => {
    expect(clipHint("Message Lyra", 0, width)).toBe("Message Lyra");
  });
});
