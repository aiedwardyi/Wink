// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SHORTCUTS, shortcutCode, shortcutKeys, shortcutLabel } from "./shortcuts";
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
