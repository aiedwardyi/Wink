// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("./App", () => ({ default: () => null }));

let disk: Map<string, string>;
let files: Map<string, unknown>;

/** happy-dom binds setItem to the instance on first use, so a page there cannot change it as in a browser. */
const newStorage = () => class {
  getItem(key: string) { return disk.get(key) ?? null; }
  setItem(key: string, value: string) { disk.set(key, String(value)); }
  removeItem(key: string) { disk.delete(key); }
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  disk = new Map();
  files = new Map();
  const request = <T>(result: T) => {
    const asked = { result, onsuccess: null as (() => void) | null };
    queueMicrotask(() => asked.onsuccess?.());
    return asked;
  };
  const store = { put: (file: unknown, id: string) => (files.set(id, file), request(id)) };
  vi.stubGlobal("indexedDB", { open: () => request({ transaction: () => ({ objectStore: () => store }) }) });
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** One tab: its own modules and its own Storage, over the storage all tabs share. */
async function openTab(prepare = (_storage: Pick<Storage, "setItem">) => {}) {
  vi.resetModules();
  const Storage = newStorage();
  const localStorage = new Storage();
  const enter = () => { vi.stubGlobal("Storage", Storage); vi.stubGlobal("localStorage", localStorage); };
  enter();
  prepare(Storage.prototype);
  document.body.innerHTML = '<div id="root"></div>';
  await import("./main");
  const [{ writeSnapshotCache }, { setDraft }, { holdRoomFiles }, { keepWaitingFiles }, { leaveSignedOut }] = await Promise.all([
    import("./state/snapshot-cache"), import("./lib/drafts"), import("./lib/room-drafts"), import("./lib/waiting-files"), import("./lib/signed-out"),
  ]);
  return {
    leaveSignedOut,
    async save() {
      enter();
      writeSnapshotCache({ bots: [], groups: [], selectedId: "b1" });
      setDraft(globalThis.localStorage, "bot:b1:t1", "Half a line");
      await keepWaitingFiles(holdRoomFiles([new File(["x"], "plan.txt")]));
    },
  };
}
const kept = () => ({ snapshot: disk.has("omb-snapshot-v2"), draft: [...disk.values()].some((value) => value.includes("Half a line")), files: files.size });
const all = { snapshot: true, draft: true, files: 1 };
const none = { snapshot: false, draft: false, files: 0 };
const browserClears = () => { disk.clear(); files.clear(); };
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

it("writes nothing of the old sign-in once another tab signed out, not even into the next one", async () => {
  const old = await openTab();
  await old.save();
  expect(kept()).toEqual(all);
  browserClears();
  await old.save();
  expect(kept()).toEqual(none);

  later(60_000);
  const next = await openTab();
  await old.save();
  expect(kept()).toEqual(none);
  await next.save();
  expect(kept()).toEqual(all);
});

it("stops the other tabs too when the session ended without the browser clearing anything", async () => {
  const [left, other] = [await openTab(), await openTab()];
  await left.leaveSignedOut();
  await other.save();
  expect(kept()).toEqual(none);

  later(60_000);
  const next = await openTab();
  await left.leaveSignedOut();
  await next.save();
  expect(kept()).toEqual(all);
});

it("keeps saving in every tab of one sign-in, also in two that opened at the same moment", async () => {
  const first = await openTab();
  later(60_000);
  const second = await openTab();
  for (const tab of [first, second]) {
    disk.delete("omb-snapshot-v2");
    files.clear();
    await tab.save();
    expect(kept()).toEqual(all);
  }

  browserClears();
  const one = await openTab();
  disk.clear();
  later(5);
  await openTab();
  await one.save();
  expect(kept()).toEqual(all);
});

it("saves as before when storage has no room for the page's own mark", async () => {
  let full = true;
  const tab = await openTab((storage) => {
    const { setItem } = storage;
    storage.setItem = function (key, value) {
      if (full) throw new DOMException("full", "QuotaExceededError");
      setItem.call(this, key, value);
    };
  });
  full = false;
  await tab.save();
  expect(kept()).toEqual(all);
});
