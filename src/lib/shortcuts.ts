export const POINT_ASK = { keys: ["Alt"], mouse: "shortcuts.rightClick" } as const;
export const POINT_DRAG = { keys: ["Alt"], mouse: "shortcuts.rightDrag" } as const;

/** Shared by key handlers, tooltips, the Ctrl+K list and the Shortcuts page. */
export const SHORTCUTS = {
  jump: ["Ctrl", "1–9"],
  workerPane: ["Alt", "1–9"],
  themes: ["Alt", "T"],
  themeCycle: ["Alt", "Shift", "T"],
  usage: ["Alt", "U"],
  usageRefresh: ["Alt", "R"],
  modelsIndex: ["Alt", "I"],
  model: ["Alt", "M"],
  pickerStyle: ["Alt", "T"],
  workers: ["Alt", "W"],
  media: ["Alt", "P"],
  check: ["Alt", "K"],
  map: ["Alt", "C"],
  folders: ["Alt", "F"],
  timeline: ["Alt", "L"],
  terminal: ["Mod", "`"],
  palette: ["Mod", "K"],
  queue: ["Mod", "Enter"],
} as const;

export type ShortcutId = keyof typeof SHORTCUTS;

/** The gray key chip the Ctrl+K list and the sidebar search share. */
export const KEY_CHIP = "shrink-0 rounded-md border border-hairline/40 px-1.5 py-0.5 text-[11px] text-ink-secondary";

/** The keys as this computer names them: Option, Cmd and Control on a Mac; `n` fills in a 1–9 key. */
export function shortcutKeys(id: ShortcutId, n?: number): string[] {
  const mac = /Mac/i.test(globalThis.navigator?.platform ?? "");
  return SHORTCUTS[id].map((key) => key === "Alt" && mac ? "Option" : key === "Ctrl" && mac ? "Control" : key === "Mod" ? (mac ? "Cmd" : "Ctrl") : key === "1–9" && n ? String(n) : key);
}

export const shortcutLabel = (id: ShortcutId, n?: number) => shortcutKeys(id, n).join("+");

/** The KeyboardEvent.code a handler matches for a letter or ` shortcut. */
export function shortcutCode(id: ShortcutId): string {
  const key = SHORTCUTS[id].at(-1)!;
  return key === "`" ? "Backquote" : `Key${key}`;
}

/** Bot rows in sidebar order: Ctrl+1 opens the first. */
export const sidebarBotIds = () =>
  Array.from(document.querySelectorAll('[data-sidebar-row-kind="bot"]'), (row) => row.getAttribute("data-sidebar-row-id"));
