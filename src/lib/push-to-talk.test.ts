import { describe, expect, it } from "vitest";

import { isPushToTalkPress } from "./push-to-talk";

describe("isPushToTalkPress", () => {
  it("rejects AltGr including the synthetic Control event on Windows", () => {
    const chord = { code: "AltRight", key: "AltGraph", ctrlKey: true, altKey: true, repeat: false };
    expect(isPushToTalkPress(chord)).toBe(false);
    const synthetic = { ...chord, code: "ControlLeft", key: "Control", getModifierState: (name: string) => name === "AltGraph" };
    expect(isPushToTalkPress(synthetic)).toBe(false);
  });

  it("starts only when Control and Option are held on a modifier keydown", () => {
    expect(isPushToTalkPress({ code: "ControlLeft", ctrlKey: true, altKey: true, repeat: false })).toBe(true);
    expect(isPushToTalkPress({ code: "AltRight", ctrlKey: true, altKey: true, repeat: false })).toBe(true);
    expect(isPushToTalkPress({ code: "KeyK", ctrlKey: true, altKey: true, repeat: false })).toBe(false);
    expect(isPushToTalkPress({ code: "ControlLeft", ctrlKey: true, altKey: false, repeat: false })).toBe(false);
    expect(isPushToTalkPress({ code: "ControlLeft", ctrlKey: true, altKey: true, repeat: true })).toBe(false);
  });
});
