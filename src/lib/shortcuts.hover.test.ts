import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PANE_TOOLS } from "./show-pane";
import { SHORTCUTS, type ShortcutId } from "./shortcuts";

/**
 * Where each shortcut's hover hint lives: the components whose control carries data-tip-key for it.
 * A string means the shortcut has no control to hover, and says why. A new shortcut must be listed
 * here, so it cannot ship without a hint.
 */
const HINTED: Record<ShortcutId, readonly string[] | string> = {
  jump: ["SidebarConversations"],
  workerPane: ["WorkerRows"],
  themes: ["SettingsModal"],
  themeCycle: "no control: it swaps the theme and shows a toast",
  usage: ["SettingsModal", "ChatPlanMeters", "TermStatusLine"],
  usageRefresh: ["UsageDesk", "UsageQuickView"],
  modelsIndex: ["SettingsModal"],
  model: ["ModelPicker"],
  pickerStyle: ["PickerStyleStrip"],
  workers: ["WorkerRows", "ShowPaneButton", "PaneTabs"],
  media: ["PaneTabs"],
  check: ["PaneTabs"],
  map: ["PaneTabs"],
  folders: ["PaneTabs"],
  timeline: ["PaneTabs"],
  terminal: ["PaneTabs"],
  palette: ["Sidebar"],
  find: "the chat header has no Find button",
  undo: "a paste in the message box has no Undo button",
  queue: "its Send button names it in its own tip text while a turn runs",
};

const root = join(__dirname, "..");
const source = (name: string) => readFileSync(join(root, "components", `${name}.tsx`), "utf8");

/** True when a data-tip-key in this source is built from shortcutLabel for this shortcut. */
function carriesHint(src: string, id: ShortcutId) {
  if (new RegExp(`data-tip-key=\\{[^\\n]*shortcutLabel\\("${id}"`).test(src)) return true;
  // Settings tabs: one row table, one data-tip-key for every row.
  if (src.includes("data-tip-key={shortcut && shortcutLabel(shortcut)}") && new RegExp(`shortcut: "${id}"`).test(src)) return true;
  // Pane tabs: one tab loop, keyed by the tool's own name.
  return (PANE_TOOLS as readonly string[]).includes(id) && /data-tip-key=\{[^\n]*shortcutLabel\(tab\.entry\)/.test(src);
}

function* files(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* files(path);
    else if (/\.tsx?$/.test(name) && !/\.test\./.test(name)) yield path;
  }
}

describe("shortcut hover hints", () => {
  it("lists every shortcut", () => {
    expect(Object.keys(HINTED).sort()).toEqual(Object.keys(SHORTCUTS).sort());
  });

  it.each(Object.entries(HINTED).filter(([, where]) => typeof where !== "string") as Array<[ShortcutId, string[]]>)("%s shows its keys on hover on every control that opens it", (id, where) => {
    for (const name of where) expect(carriesHint(source(name), id), `${name} must put shortcutLabel("${id}") on a data-tip-key`).toBe(true);
  });

  it("gives a reason for each shortcut without a hovered control", () => {
    for (const [, where] of Object.entries(HINTED)) if (typeof where === "string") expect(where.length).toBeGreaterThan(10);
  });

  it("writes every key hint from shortcutLabel, never by hand", () => {
    for (const path of files(root)) {
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (line.includes("data-tip-key=") && !line.includes("shortcutLabel(")) throw new Error(`${path}: ${line.trim()}`);
      }
    }
  });
});
