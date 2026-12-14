// Only the synthetic text draft survives a reload, scoped to this tab and trial origin.
// All conversation history must still come from the bridge snapshot.
const tab = window.sessionStorage;
const draftKey = "omb-drafts";
const tabKey = "wink-t3-lab-drafts";
for (const name of ["localStorage", "sessionStorage"]) {
  const values = new Map<string, string>();
  const drafts = name === "localStorage";
  const saved = drafts ? tab.getItem(tabKey) : null;
  if (saved !== null) values.set(draftKey, saved);
  const storage: Storage = {
    get length() { return values.size; },
    key: (index) => [...values.keys()][index] ?? null,
    clear: () => {
      if (drafts) tab.removeItem(tabKey);
      values.clear();
    },
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      if (drafts && key === draftKey) tab.setItem(tabKey, String(value));
      values.set(key, String(value));
    },
    removeItem: (key) => {
      if (drafts && key === draftKey) tab.removeItem(tabKey);
      values.delete(key);
    },
  };
  Object.defineProperty(window, name, { value: storage });
}
