import { TEXT_FIELD } from "./stale-build";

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
  find: ["Mod", "F"],
  undo: ["Mod", "Z"],
  queue: ["Mod", "Enter"],
} as const;

export type ShortcutId = keyof typeof SHORTCUTS;

/** What Option types on each shortcut key of a US Mac keyboard, then with Caps Lock on where that differs. "Dead" is an accent waiting for its letter. */
export const US_OPTION = new Map(Object.entries({
  T: ["†"], "Shift+T": ["ˇ"], U: ["Dead", "¨"], R: ["®"], I: ["Dead", "ˆ"], "Shift+I": ["ˆ"], M: ["µ", "Â"], W: ["∑"], P: ["π", "∏"],
  K: ["˚"], C: ["ç", "Ç"], F: ["ƒ", "Ï"], L: ["¬", "Ò"],
  1: ["¡"], 2: ["™"], 3: ["£"], 4: ["¢"], 5: ["∞"], 6: ["§"], 7: ["¶"], 8: ["•"], 9: ["ª"],
}));

/** The gray key chip the Ctrl+K list and the sidebar search share. */
export const KEY_CHIP = "shrink-0 rounded-md border border-hairline/40 px-1.5 py-0.5 text-[11px] text-ink-secondary";

const onMac = () => /Mac/i.test(globalThis.navigator?.platform ?? "");

/** The keys as this computer names them: Option, Cmd and Control on a Mac; `n` fills in a 1–9 key. */
export function shortcutKeys(id: ShortcutId, n?: number): string[] {
  const mac = onMac();
  return SHORTCUTS[id].map((key) => key === "Alt" && mac ? "Option" : key === "Ctrl" && mac ? "Control" : key === "Mod" ? (mac ? "Cmd" : "Ctrl") : key === "1–9" && n ? String(n) : key);
}

export const shortcutLabel = (id: ShortcutId, n?: number) => shortcutKeys(id, n).join("+");

/** The KeyboardEvent.code a handler matches for a letter or ` shortcut. */
export function shortcutCode(id: ShortcutId): string {
  const key = SHORTCUTS[id].at(-1)!;
  return key === "`" ? "Backquote" : `Key${key}`;
}

// "Process" is a key an input method holds, so it has no letter of its own yet.
const OTHER_SCRIPT = /^(?:Process$|(?!\p{Script=Latin})[\p{L}\p{M}])/u;

export function shortcutLetter(event: Pick<KeyboardEvent, "code" | "key">, id: "find" | "palette" | "undo"): boolean {
  return OTHER_SCRIPT.test(event.key) ? event.code === shortcutCode(id) : event.key.toUpperCase() === SHORTCUTS[id][1];
}

/** A Mac's Option key typing a character a US keyboard does not have on that key (@, [, an accent) into the focused text box or terminal: no shortcut may take it. */
export function optionTypes(event: Pick<KeyboardEvent, "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "code" | "key">): boolean {
  if (!event.altKey || event.ctrlKey || event.metaKey || (event.key.length !== 1 && event.key !== "Dead") || !onMac()) return false;
  const key = `${event.shiftKey ? "Shift+" : ""}${event.code.replace(/^(Key|Digit)/, "")}`;
  if (/^[a-z0-9\s]$/i.test(event.key) || US_OPTION.get(key)?.includes(event.key)) return false;
  const active = document.activeElement;
  return active instanceof HTMLElement && (active.matches(TEXT_FIELD) || active.isContentEditable);
}

/** Bot rows in sidebar order: Ctrl+1 opens the first. */
export const sidebarBotIds = () =>
  Array.from(document.querySelectorAll('[data-sidebar-row-kind="bot"]'), (row) => row.getAttribute("data-sidebar-row-id"));
