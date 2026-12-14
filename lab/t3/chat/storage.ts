// Keep the first returned text and the other unsent rows in this trial tab across reload.
// All conversation history must still come from the bridge snapshot.
const tab = window.sessionStorage;
const draftKeys = new Map([
  ["omb-drafts", "wink-t3-lab-drafts"],
  ["omb-failed-sends", "wink-t3-lab-unsent"],
]);
for (const name of ["localStorage", "sessionStorage"]) {
  const values = new Map<string, string>();
  const retained = name === "localStorage" ? draftKeys : new Map<string, string>();
  for (const [key, tabKey] of retained) {
    const saved = tab.getItem(tabKey);
    if (saved !== null) values.set(key, saved);
  }
  const storage: Storage = {
    get length() { return values.size; },
    key: (index) => [...values.keys()][index] ?? null,
    clear: () => {
      for (const tabKey of retained.values()) tab.removeItem(tabKey);
      values.clear();
    },
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      const tabKey = retained.get(key);
      if (tabKey) tab.setItem(tabKey, String(value));
      values.set(key, String(value));
    },
    removeItem: (key) => {
      const tabKey = retained.get(key);
      if (tabKey) tab.removeItem(tabKey);
      values.delete(key);
    },
  };
  Object.defineProperty(window, name, { value: storage });
}
