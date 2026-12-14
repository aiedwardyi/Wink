// Install before importing Wink. Reloads must come from the bridge snapshot.
for (const name of ["localStorage", "sessionStorage"]) {
  const values = new Map<string, string>();
  const storage: Storage = {
    get length() { return values.size; },
    key: (index) => [...values.keys()][index] ?? null,
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: (key) => { values.delete(key); },
  };
  Object.defineProperty(window, name, { value: storage });
}
