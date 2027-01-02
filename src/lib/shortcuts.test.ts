// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SHORTCUTS, US_OPTION, optionTypes, shortcutCode, shortcutKeys, shortcutLabel, shortcutLetter } from "./shortcuts";
import { mountGlobalTooltips } from "./tooltips";

const src = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(join(src, path), "utf8");

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("shortcut labels", () => {
  it.each([
    ["Win32", "Alt+T", "Ctrl+K", "Ctrl+3", "Alt+2"],
    ["MacIntel", "Option+T", "Cmd+K", "Control+3", "Option+2"],
  ])("names keys the way %s does", (platform, themes, palette, jump, worker) => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    expect([shortcutLabel("themes"), shortcutLabel("palette"), shortcutLabel("jump", 3), shortcutLabel("workerPane", 2)]).toEqual([themes, palette, jump, worker]);
    expect(shortcutKeys("jump")).toEqual([jump.split("+")[0], "1–9"]);
  });

  it("gives handlers the physical key each label names", () => {
    expect(shortcutCode("themes")).toBe("KeyT");
    expect(shortcutCode("modelsIndex")).toBe("KeyI");
    expect(shortcutCode("terminal")).toBe("Backquote");
    // SAFETY: Object.keys of the const SHORTCUTS object lists exactly its ids.
    for (const id of Object.keys(SHORTCUTS) as (keyof typeof SHORTCUTS)[]) {
      const key = SHORTCUTS[id].at(-1)!;
      if (/^[A-Z]$/.test(key)) expect(shortcutCode(id)).toBe(`Key${key}`);
    }
  });

  it("gives no two Alt shortcuts the same letter", () => {
    // pickerStyle answers only inside the open model picker, where it takes Alt+T from themes.
    const keys = Object.entries(SHORTCUTS).filter(([id, [first]]) => first === "Alt" && id !== "pickerStyle").map(([, parts]) => parts.join("+"));
    expect(keys).toEqual([...new Set(keys)]);
    expect(SHORTCUTS.pickerStyle).toEqual(SHORTCUTS.themes);
  });

  it("keeps no second copy of a shortcut key in the handlers, the list or the tooltips", () => {
    for (const path of ["App.tsx", "components/ModelPicker.tsx", "components/QuickModelPicker.tsx", "components/CommandPalette.tsx", "lib/usage-auto-refresh.ts"]) {
      const code = read(path);
      expect(code, path).not.toMatch(/code [!=]== "(Key[A-Z]|Backquote)"/);
      expect(code, path).not.toMatch(/toLowerCase\(\) === "k"/);
    }
    expect(read("components/KeyboardShortcuts.tsx")).not.toMatch(/\[(alt|mod), "/);
    for (const path of ["components/WorkerRows.tsx", "components/PickerStyleStrip.tsx", "components/ModelPicker.tsx", "components/UsageDesk.tsx", "components/UsageQuickView.tsx"]) {
      expect(read(path), path).not.toMatch(/\((Alt|Option|\$\{[^}]+\})\+/);
    }
    expect(read("lib/i18n-catalog.ts")).not.toMatch(/"[^"]*\(Alt[+ ][A-Z]\)"/);
  });
});

describe("Ctrl and Cmd letters", () => {
  it.each([
    ["US", "f", "KeyF", "find"],
    ["US", "K", "KeyK", "palette"],
    ["US", "z", "KeyZ", "undo"],
    ["US", "y", "KeyY", ""],
    ["German", "z", "KeyY", "undo"],
    ["German", "y", "KeyZ", ""],
    ["French", "z", "KeyW", "undo"],
    ["French", "w", "KeyZ", ""],
    ["Dvorak", "f", "KeyU", "find"],
    ["Dvorak", "k", "KeyV", "palette"],
    ["Dvorak", "Z", "Slash", "undo"],
    ["Dvorak", "u", "KeyF", ""],
    ["Dvorak", "t", "KeyK", ""],
    ["Korean", "ㄹ", "KeyF", "find"],
    ["Korean", "ㅏ", "KeyK", "palette"],
    ["Korean", "ㅋ", "KeyZ", "undo"],
    ["Korean", "ㅁ", "KeyA", ""],
    ["Korean IME", "Process", "KeyF", "find"],
    ["Russian", "а", "KeyF", "find"],
    ["Russian", "л", "KeyK", "palette"],
    ["Russian", "я", "KeyZ", "undo"],
    ["Russian", "ф", "KeyA", ""],
    ["Greek", "φ", "KeyF", "find"],
    ["Hindi", "ि", "KeyF", "find"],
    ["Dead key", "Dead", "KeyK", ""],
    ["Dvorak", ";", "KeyZ", ""],
    ["Dvorak", ":", "KeyZ", ""],
    ["French BEPO", "ê", "KeyZ", ""],
    ["Croatian AltGr", "[", "KeyF", ""],
    ["Croatian AltGr", "đ", "KeyF", ""],
    ["Mac Option", "ƒ", "KeyF", ""],
    ["Mac Option", "˚", "KeyK", ""],
  ])("%s matches the letter first for %s on %s", (_layout, key, code, expected) => {
    const matches = (["find", "palette", "undo"] as const).filter((id) => shortcutLetter({ key, code }, id));
    expect(matches).toEqual(expected ? [expected] : []);
  });
});

describe("Option in a text box on a Mac", () => {
  const KEYS = "T U R I M W P K C F L 1 2 3 4 5 6 7 8 9 Shift+T Shift+I".split(" ");
  const types = (name: string, key: string) => {
    const letter = name.replace("Shift+", "");
    return optionTypes(new KeyboardEvent("keydown", { altKey: true, shiftKey: name !== letter, code: `${/\d/.test(letter) ? "Digit" : "Key"}${letter}`, key: key === "Space" ? " " : key }));
  };
  const focusBox = () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    document.body.appendChild(document.createElement("textarea")).focus();
  };

  // What Option puts on each of KEYS, from the Mac layouts VS Code ships; then the keys that go to the text.
  it.each([
    ["US", "† Dead ® Dead µ ∑ π ˚ ç ƒ ¬ ¡ ™ £ ¢ ∞ § ¶ • ª ˇ ˆ", ""],
    ["Korean", "t u r i m w p k c f l 1 2 3 4 5 6 7 8 9 T I", ""],
    ["German", "† Dead ® ⁄ µ ∑ π ∆ ç ƒ @ ¡ “ ¶ ¢ [ ] | { } ˝ Û", "I K L 2 3 5 6 7 8 9 Shift+T Shift+I"],
    ["Swiss", "† ° ® ¡ µ ∑ π ∆ © ƒ ¬ ± “ # Ç [ ] | { } Î ı", "U I K C 1 2 3 4 5 6 7 8 9 Shift+T Shift+I"],
    ["Spanish", "† Space ® Space µ æ π § © ƒ Space | @ # ¢ ∞ ¬ ÷ “ ” ‡ Space", "W K C 1 2 3 6 7 8 9 Shift+T"],
    ["UK", "† Dead ® Dead µ ∑ π ˚ ç ƒ ¬ ¡ € # ¢ ∞ § ¶ • ª Ê È", "2 3 Shift+T Shift+I"],
    ["Swedish", "† ü ® ı ’ Ω π ª ç ƒ ﬁ © @ £ $ ∞ § | [ ] ‡ ˆ", "U I M W K L 1 2 4 7 8 9 Shift+T"],
    ["French", "† º ® î ∞ Â π È © ƒ ¬ \uf8ff ë “ ‘ { ¶ « ¡ Ç ™ ï", "U I M W K C 1 2 3 4 5 6 7 8 9 Shift+T Shift+I"],
    ["Italian", "™ Dead ® œ µ Ω π º © ƒ ¬ « “ ‘ ¥ ~ ‹ ÷ Dead Dead Ò Œ", "T I W K C 1 2 3 4 5 6 7 8 9 Shift+T Shift+I"],
    ["Polish", "† Dead ® Dead Ķ ∑ Ļ Ż ć ń ł Ń ™ € ß į § ¶ • Ľ ś ť", "M P K C F L 1 3 4 5 9 Shift+T Shift+I"],
  ])("%s: only a character a US keyboard does not have there is typed", (_layout, characters, typed) => {
    focusBox();
    const keys = characters.split(" ");
    expect(keys).toHaveLength(KEYS.length);
    expect(KEYS.filter((name, i) => types(name, keys[i]!)).join(" ")).toBe(typed);
  });

  it("keeps the US shortcuts with Caps Lock on", () => {
    focusBox();
    for (const [name, key] of [["T", "†"], ["U", "¨"], ["I", "ˆ"], ["M", "Â"], ["P", "∏"], ["C", "Ç"], ["F", "Ï"], ["L", "Ò"]] as const) expect(types(name, key), name).toBe(false);
  });

  it("knows the US character of every Option shortcut", () => {
    const wanted = Object.values(SHORTCUTS).filter(([first]) => first === "Alt")
      .flatMap(([, ...keys]) => keys.at(-1) === "1–9" ? [..."123456789"] : [keys.join("+")]);
    expect(wanted.filter((name) => !US_OPTION.has(name))).toEqual([]);
  });
});

describe("tooltip key", () => {
  it("shows the key after the name in secondary ink", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const unmount = mountGlobalTooltips();
    try {
      const button = document.body.appendChild(document.createElement("button"));
      button.setAttribute("title", "Themes");
      button.setAttribute("data-tip-key", "Alt+T");
      button.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
      vi.advanceTimersByTime(400);
      const tip = document.querySelector("[data-global-tip]")!;
      expect(tip.firstChild?.textContent).toBe("Themes");
      expect(tip.lastElementChild?.textContent).toBe("Alt+T");
      expect(tip.lastElementChild?.className).toContain("text-ink-secondary");
    } finally {
      unmount();
    }
  });

  it("keeps the control's key on a hint inside it", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const unmount = mountGlobalTooltips();
    try {
      const row = document.body.appendChild(document.createElement("div"));
      row.setAttribute("title", "Juno");
      row.setAttribute("data-tip-key", "Ctrl+2");
      const name = row.appendChild(document.createElement("span"));
      name.setAttribute("title", "Double-click to rename");
      name.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
      vi.advanceTimersByTime(400);
      expect(document.querySelector("[data-global-tip]")?.textContent).toBe("Double-click to renameCtrl+2");
    } finally {
      unmount();
    }
  });

  it("leaves a tip with no key as plain text", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const unmount = mountGlobalTooltips();
    try {
      const button = document.body.appendChild(document.createElement("button"));
      button.setAttribute("title", "Search");
      button.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
      vi.advanceTimersByTime(400);
      expect(document.querySelector("[data-global-tip]")?.children).toHaveLength(0);
    } finally {
      unmount();
    }
  });
});
