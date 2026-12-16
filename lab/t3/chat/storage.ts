// Keep the first returned text and the other unsent rows in this trial tab across reload.
// All conversation history must still come from the bridge snapshot.
declare global {
  interface Window { __winkT3Connected?: boolean }
}

let tab: Storage | undefined;
try { tab = window.sessionStorage; } catch { /* No durable recovery in this tab. */ }
const draftKeys = new Map([
  ["omb-drafts", "wink-t3-lab-drafts"],
  ["omb-failed-sends", "wink-t3-lab-unsent"],
]);
// Each waiting message has a key of its own under the unsent ones.
const waiting = "omb-failed-sends:";
const waitingTab = "wink-t3-lab-unsent:";
const liveKey = "wink-t3-lab-connected";
const liveKeys = new Set([...draftKeys.keys(), "omb-draft-send-ids"]);
const retainedLive = (key: string) => liveKeys.has(key) || key.startsWith(waiting);
type Receipt = { id: string; sendId: string };

function liveDrafts() {
  const values = new Map<string, string>();
  let receipts: Receipt[] = [];
  let restoring = false;
  let verified = true;
  let saved: string | null = null;
  function load() {
    if (!tab) throw new Error("No trial storage");
    saved = tab.getItem(liveKey);
    if (saved === null) return;
    const record = JSON.parse(saved);
    if (!Array.isArray(record.receipts) || !record.receipts.every((row: Receipt) =>
        typeof row?.id === "string" && typeof row.sendId === "string")) throw new Error("Invalid trial receipts");
    receipts = record.receipts;
    for (const key of Object.keys(record).filter(retainedLive)) {
      const entries = JSON.parse(record[key]);
      if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new Error("Invalid trial drafts");
      if (key.startsWith(waiting)) {
        delete entries.send.sending;
      } else if (key === "omb-failed-sends") {
        // The normal store re-posts unanswered sends on mount. Keep these for manual Retry.
        for (const list of Object.values(entries) as { sending?: unknown }[][]) {
          for (const row of list) delete row.sending;
        }
      }
      values.set(key, JSON.stringify(entries));
    }
  }
  try { load(); } catch {
    values.clear();
    return { values, save() {}, restore: () => false };
  }

  function save() {
    if (restoring) return;
    const draft = Object.fromEntries([...values].filter(([key]) => retainedLive(key)));
    const next = JSON.stringify({ ...draft, receipts });
    if (!tab || tab.getItem(liveKey) !== saved) throw new Error("Trial drafts changed");
    tab.setItem(liveKey, next);
    if (tab.getItem(liveKey) !== next) throw new Error("Trial drafts not saved");
    saved = next;
  }

  return {
    values, save,
    restore<T extends Receipt>(items: T[], apply: (item: T) => void) {
      if (!verified || tab?.getItem(liveKey) !== saved) return false;
      const fresh = items.filter(item => !receipts.some(row => row.id === item.id && row.sendId === item.sendId));
      if (fresh.some(item => receipts.some(row => row.id === item.id || row.sendId === item.sendId))) return false;
      if (!fresh.length) return true;
      // One sessionStorage write commits both the visible rows and their pickup IDs.
      verified = false;
      restoring = true;
      try {
        for (const item of fresh) apply(item);
      } finally {
        restoring = false;
      }
      receipts = [...receipts, ...fresh.map(({ id, sendId }) => ({ id, sendId }))];
      save();
      verified = true;
      return true;
    },
  };
}

export const connectedDrafts = window.__winkT3Connected === true ? liveDrafts() : undefined;

for (const name of ["localStorage", "sessionStorage"]) {
  const live = name === "localStorage" ? connectedDrafts : undefined;
  const values = live?.values ?? new Map<string, string>();
  const retained = (key: string) => name !== "localStorage" ? undefined
    : draftKeys.get(key) ?? (key.startsWith(waiting) ? waitingTab + key.slice(waiting.length) : undefined);
  if (!live && tab && name === "localStorage") {
    for (const [key, tabKey] of draftKeys) {
      const saved = tab.getItem(tabKey);
      if (saved !== null) values.set(key, saved);
    }
    for (let i = 0; i < tab.length; i++) {
      const tabKey = tab.key(i)!;
      if (tabKey.startsWith(waitingTab)) values.set(waiting + tabKey.slice(waitingTab.length), tab.getItem(tabKey)!);
    }
  }
  const storage: Storage = {
    get length() { return values.size; },
    key: (index) => [...values.keys()][index] ?? null,
    clear: () => {
      const keys = [...values.keys()];
      values.clear();
      if (live) live.save();
      else for (const key of keys) { const tabKey = retained(key); if (tabKey) tab?.removeItem(tabKey); }
    },
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      const tabKey = retained(key);
      if (!live && tabKey) tab?.setItem(tabKey, String(value));
      values.set(key, String(value));
      if (live && retainedLive(key)) live.save();
    },
    removeItem: (key) => {
      const tabKey = retained(key);
      if (!live && tabKey) tab?.removeItem(tabKey);
      values.delete(key);
      if (live && retainedLive(key)) live.save();
    },
  };
  Object.defineProperty(window, name, { value: storage });
}
