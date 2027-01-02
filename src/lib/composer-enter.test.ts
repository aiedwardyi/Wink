import { describe, expect, it } from "vitest";

import { composerEnterIntent, isComposerEnterKey, isHangul, modUsedAfter } from "./composer-enter";

function enter(
  overrides: {
    shiftKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    key?: string;
    code?: string;
    keyCode?: number;
    isComposing?: boolean;
  } = {},
) {
  return {
    key: overrides.key ?? "Enter",
    code: overrides.code ?? "Enter",
    shiftKey: overrides.shiftKey ?? false,
    ctrlKey: overrides.ctrlKey,
    metaKey: overrides.metaKey,
    keyCode: overrides.keyCode,
    isComposing: overrides.isComposing,
  };
}

const idle = { composing: false, justEnded: false };

describe("isComposerEnterKey", () => {
  it("matches Enter and NumpadEnter, including NumpadEnter without key Enter", () => {
    expect(isComposerEnterKey({ key: "Enter" })).toBe(true);
    expect(isComposerEnterKey({ key: "Enter", code: "NumpadEnter" })).toBe(true);
    expect(isComposerEnterKey({ key: "Unidentified", code: "NumpadEnter" })).toBe(true);
    expect(isComposerEnterKey({ key: "Tab", code: "Tab" })).toBe(false);
    expect(isComposerEnterKey({ key: "Unidentified", code: "Enter" })).toBe(false);
  });
});

describe("isHangul", () => {
  it("tells Hangul from kana, kanji and Latin", () => {
    expect(isHangul("요")).toBe(true);
    expect(isHangul("ㅎ")).toBe(true);
    expect(isHangul("日本語")).toBe(false);
    expect(isHangul("にほん")).toBe(false);
    expect(isHangul("你好")).toBe(false);
    expect(isHangul("hi")).toBe(false);
    expect(isHangul(null)).toBe(false);
  });
});

describe("composerEnterIntent", () => {
  it("sends on plain Enter when the composer is idle", () => {
    expect(composerEnterIntent(enter({ keyCode: 13 }), idle)).toBe("send");
  });

  it("inserts a newline on Shift+Enter", () => {
    expect(composerEnterIntent(enter({ shiftKey: true, keyCode: 13 }), idle)).toBe("newline");
  });

  it("sends after the turn on Ctrl+Enter and Cmd+Enter", () => {
    expect(composerEnterIntent(enter({ ctrlKey: true, keyCode: 13 }), idle)).toBe("send-after");
    expect(composerEnterIntent(enter({ metaKey: true, keyCode: 13 }), idle)).toBe("send-after");
    expect(composerEnterIntent(enter({ ctrlKey: true, code: "NumpadEnter", keyCode: 13 }), idle)).toBe("send-after");
  });

  it("keeps Shift a newline even with Ctrl or Cmd", () => {
    expect(composerEnterIntent(enter({ ctrlKey: true, shiftKey: true, keyCode: 13 }), idle)).toBe("newline");
    expect(composerEnterIntent(enter({ metaKey: true, shiftKey: true, keyCode: 13 }), idle)).toBe("newline");
  });

  it("never sends Ctrl+Enter or Cmd+Enter mid-composition", () => {
    const composing = { composing: true, justEnded: false };
    expect(composerEnterIntent(enter({ ctrlKey: true, keyCode: 13, isComposing: true }), composing)).toBe("none");
    expect(composerEnterIntent(enter({ metaKey: true, keyCode: 229, isComposing: true }), idle)).toBe("none");
    expect(composerEnterIntent(enter({ ctrlKey: true, keyCode: 13 }), { composing: false, justEnded: true })).toBe("none");
    expect(composerEnterIntent(enter({ ctrlKey: true, isComposing: true }), idle)).toBe("none");
  });

  it.each([{ ctrlKey: true }, { metaKey: true }])("sends after the turn with a touch device's keyboard: %s", (mod) => {
    const touch = { ...idle, touch: true };
    expect(composerEnterIntent(enter({ ...mod, keyCode: 13 }), touch)).toBe("send-after");
    expect(composerEnterIntent(enter({ ...mod, keyCode: 229 }), touch)).toBe("none");
    expect(composerEnterIntent(enter({ ...mod, keyCode: 13 }), { ...touch, composing: true })).toBe("none");
    expect(composerEnterIntent(enter({ ...mod, keyCode: 13 }), { ...touch, justEnded: true })).toBe("none");
    expect(composerEnterIntent(enter({ ...mod, shiftKey: true, keyCode: 13 }), touch)).toBe("newline");
  });

  it("does not send while an IME is composing", () => {
    expect(composerEnterIntent(enter({ keyCode: 13, isComposing: true }), { composing: true, justEnded: false })).toBe(
      "none",
    );
  });

  it("does not send the Windows IME confirm-Enter (keyCode 229)", () => {
    expect(composerEnterIntent(enter({ keyCode: 229, isComposing: true }), idle)).toBe("none");
  });

  it("does not send the Enter that lands in the same frame as compositionend", () => {
    expect(composerEnterIntent(enter({ keyCode: 13 }), { composing: false, justEnded: true })).toBe("none");
  });

  it("sends the real Enter that follows a Hangul commit, never the IME's own", () => {
    const hangul = { composing: false, justEnded: true, hangul: true };
    expect(composerEnterIntent(enter({ keyCode: 13 }), hangul)).toBe("send");
    expect(composerEnterIntent(enter({ ctrlKey: true, keyCode: 13 }), hangul)).toBe("send-after");
    expect(composerEnterIntent(enter({ keyCode: 229, isComposing: true }), hangul)).toBe("none");
    expect(composerEnterIntent(enter({}), hangul)).toBe("none");
    expect(composerEnterIntent(enter({ shiftKey: true, keyCode: 13 }), hangul)).toBe("newline");
    expect(composerEnterIntent(enter({ keyCode: 13 }), { ...hangul, composing: true })).toBe("none");
    expect(composerEnterIntent(enter({ keyCode: 13 }), { ...hangul, touch: true })).toBe("newline");
  });

  it("still blocks the Enter after a Japanese or Chinese candidate pick", () => {
    expect(composerEnterIntent(enter({ keyCode: 13 }), { composing: false, justEnded: true, hangul: false })).toBe("none");
  });

  it("still sends when isComposing is stuck after composition has ended", () => {
    expect(composerEnterIntent(enter({ keyCode: 13, isComposing: true }), idle)).toBe("send");
  });

  it("does not send-through a stuck isComposing flag when keyCode is missing", () => {
    expect(composerEnterIntent(enter({ isComposing: true }), idle)).toBe("none");
  });

  it("inserts a newline on a touch keyboard's Enter, composing or not", () => {
    const touch = { ...idle, touch: true };
    expect(composerEnterIntent(enter({ keyCode: 13 }), touch)).toBe("newline");
    expect(composerEnterIntent(enter({ keyCode: 13, isComposing: true }), touch)).toBe("newline");
  });

  it("sends NumpadEnter the same as Enter", () => {
    expect(composerEnterIntent(enter({ code: "NumpadEnter", keyCode: 13 }), idle)).toBe("send");
    expect(composerEnterIntent(enter({ key: "Unidentified", code: "NumpadEnter", keyCode: 13 }), idle)).toBe("send");
  });

  it("does not treat code Enter alone as a send key", () => {
    expect(composerEnterIntent(enter({ key: "Unidentified", code: "Enter", keyCode: 13 }), idle)).toBe("none");
  });

  it("ignores other keys", () => {
    expect(composerEnterIntent(enter({ key: "Tab", code: "Tab", keyCode: 9 }), idle)).toBe("none");
  });

  it("reads isComposing and keyCode from nativeEvent the way React keydown does", () => {
    expect(
      composerEnterIntent(
        { key: "Enter", code: "Enter", shiftKey: false, nativeEvent: { isComposing: false, keyCode: 13 } },
        idle,
      ),
    ).toBe("send");
    expect(
      composerEnterIntent(
        { key: "Enter", code: "Enter", shiftKey: false, nativeEvent: { isComposing: true, keyCode: 229 } },
        idle,
      ),
    ).toBe("none");
    expect(
      composerEnterIntent(
        { key: "Enter", code: "Enter", shiftKey: false, nativeEvent: { isComposing: true, keyCode: 13 } },
        idle,
      ),
    ).toBe("send");
  });
});

describe("modUsedAfter", () => {
  type Key = Parameters<typeof modUsedAfter>[0];
  const ctrl: Key = { key: "Control", code: "ControlLeft", ctrlKey: true };
  const v: Key = { key: "v", code: "KeyV", ctrlKey: true };
  const used = (...keys: Key[]) => keys.reduce((was, key) => modUsedAfter(key, was), false);
  const cmd: Key = { key: "Meta", code: "MetaLeft", metaKey: true };

  it.each<[string, Key[]]>([
    ["Ctrl+V", [ctrl, v]],
    ["Ctrl held long before and after V", [ctrl, { ...ctrl, repeat: true }, v, { ...ctrl, repeat: true }]],
    ["Cmd+V", [cmd, { key: "v", code: "KeyV", metaKey: true }]],
    ["Ctrl+V on a Korean keyboard", [ctrl, { key: "Process", code: "KeyV", ctrlKey: true }]],
    ["Ctrl+Shift+V", [ctrl, { key: "Shift", code: "ShiftLeft", ctrlKey: true }, { key: "V", code: "KeyV", ctrlKey: true }]],
  ])("takes the Ctrl or Cmd of a paste: %s", (_name, keys) => {
    expect(used(...keys)).toBe(true);
    expect(composerEnterIntent(enter({ ctrlKey: true, keyCode: 13 }), { ...idle, modUsed: used(...keys) })).toBe("send");
  });

  it.each<[string, Key[]]>([
    ["Ctrl alone", [ctrl]],
    ["Ctrl pressed again after Ctrl+V", [ctrl, v, ctrl]],
    ["Ctrl+Left", [ctrl, { key: "ArrowLeft", code: "ArrowLeft", ctrlKey: true }]],
    ["Ctrl+Shift+Left", [ctrl, { key: "Shift", code: "ShiftLeft", ctrlKey: true }, { key: "ArrowLeft", code: "ArrowLeft", ctrlKey: true }]],
    ["Cmd+Left", [cmd, { key: "ArrowLeft", code: "ArrowLeft", metaKey: true }]],
    ["Ctrl+Z", [ctrl, { key: "z", code: "KeyZ", ctrlKey: true }]],
    ["Ctrl+Left after Ctrl+V", [ctrl, v, { key: "ArrowLeft", code: "ArrowLeft", ctrlKey: true }]],
    ["the other Ctrl after Ctrl+V", [ctrl, v, { ...ctrl, code: "ControlRight" }]],
    ["Ctrl after typing", [{ key: "a", code: "KeyA" }, ctrl]],
    ["a second Ctrl+Enter in one hold", [ctrl, { key: "Enter", code: "Enter", ctrlKey: true }]],
    ["the Enter an IME takes first", [ctrl, { key: "Process", code: "Enter", ctrlKey: true }]],
    ["a Ctrl an IME takes", [ctrl, v, { key: "Process", code: "ControlLeft", ctrlKey: true }]],
  ])("leaves it for Ctrl+Enter: %s", (_name, keys) => {
    expect(used(...keys)).toBe(false);
  });
});
