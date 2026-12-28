// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("./App", () => ({ default: () => null }));

let disk: Map<string, string>;
let files: Map<string, unknown>;
let streams: { onopen: (() => void) | null }[];
let close: (() => Promise<void>)[];
let reload: ReturnType<typeof vi.fn>;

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
  streams = [];
  close = [];
  reload = vi.fn();
  vi.stubGlobal("location", Object.assign(new URL("https://aaaaaaaaaaaaaaaa.app.getwink.dev/"), { reload, replace: vi.fn() }));
  vi.stubGlobal("EventSource", class {
    onopen = null;
    constructor() { streams.push(this); }
    close() {}
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  for (const unmount of close) await unmount();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** One tab: its own modules and its own Storage, over the storage all tabs share. */
async function openTab(prepare = (_storage: Pick<Storage, "setItem">) => {}) {
  vi.resetModules();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  const Storage = newStorage();
  const localStorage = new Storage();
  const enter = () => { vi.stubGlobal("Storage", Storage); vi.stubGlobal("localStorage", localStorage); };
  enter();
  prepare(Storage.prototype);
  document.body.innerHTML = '<div id="root"></div>';
  await import("./main");
  const [{ writeSnapshotCache }, { rememberFailedComposerSend, setDraft, useDraft }, { holdRoomFiles }, { keepWaitingFiles }, { leaveSignedOut }, { holdBulletin }, { editMemory }] = await Promise.all([
    import("./state/snapshot-cache"), import("./lib/drafts"), import("./lib/room-drafts"), import("./lib/waiting-files"), import("./lib/signed-out"), import("./lib/room-bulletin"), import("./lib/memory-drafts"),
  ]);
  let line: (typeof streams)[number] | undefined;
  let box: ReturnType<typeof useDraft>;
  return {
    leaveSignedOut,
    typed: () => box[0],
    async type(text: string) {
      enter();
      const { act } = await import("react");
      await act(async () => box[1](text));
    },
    /** The live line opens, the first time or again. */
    async connect() {
      enter();
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      const { act, createElement } = await import("react");
      if (!line) {
        const [{ createRoot }, { StoreProvider }] = await Promise.all([import("react-dom/client"), import("./state/store")]);
        const Box = () => { box = useDraft("bot:b1:t1"); return null; };
        const root = createRoot(document.createElement("div"));
        close.push(() => act(async () => root.unmount()));
        await act(async () => root.render(createElement(StoreProvider, null, createElement(Box))));
        line = streams.at(-1)!;
      }
      await act(async () => line!.onopen!());
    },
    async save() {
      enter();
      writeSnapshotCache({ bots: [], groups: [], selectedId: "b1" });
      setDraft(globalThis.localStorage, "bot:b1:t1", "Half a line");
      rememberFailedComposerSend("bot:b1:t1", { sendId: crypto.randomUUID(), text: "A line that waits", requestText: "A line that waits", threadId: "t1" });
      holdBulletin("g1", "A group notice");
      editMemory("b1", "A bot's note");
      await keepWaitingFiles(holdRoomFiles([new File(["x"], "plan.txt")]));
    },
  };
}
const words = ["Half a line", "A line that waits", "A group notice", "A bot's note"];
const kept = () => ({ snapshot: disk.has("omb-snapshot-v2"), typed: words.filter((word) => [...disk.values()].some((value) => value.includes(word))), files: files.size > 0 });
const all = { snapshot: true, typed: words, files: true };
const typed = { snapshot: false, typed: words, files: true };
const browserClears = () => { disk.clear(); files.clear(); };
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

it("writes nothing the old sign-in was sent once another tab signed out, only what the person typed", async () => {
  const old = await openTab();
  await old.save();
  expect(kept()).toEqual(all);
  browserClears();
  await old.save();
  expect(kept()).toEqual(typed);

  later(60_000);
  const next = await openTab();
  await old.save();
  expect(kept()).toEqual(typed);
  await next.save();
  expect(kept()).toEqual(all);
});

it("stops the other tabs too when the session ended without the browser clearing anything", async () => {
  const [left, other] = [await openTab(), await openTab()];
  await left.leaveSignedOut();
  await other.save();
  expect(kept()).toEqual(typed);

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

it("makes random ids on a plain HTTP page, where the browser has none", async () => {
  vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
  await openTab();
  const ids = Array.from({ length: 50 }, () => crypto.randomUUID());
  expect(new Set(ids).size).toBe(ids.length);
  for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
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

it.each([
  ["a new sign-in", async () => { later(60_000); await openTab(); }],
  ["nothing stored at all", async () => {}],
])("a tab that comes back to %s never loads itself, and saves what was typed before with the next change", async (_case, signIn) => {
  const old = await openTab();
  await old.connect();
  await old.type("Half a line");
  await old.save();
  browserClears();
  await signIn();
  await old.connect();
  await old.connect();
  expect(reload).not.toHaveBeenCalled();
  expect(old.typed()).toBe("Half a line");
  expect(kept().typed).toEqual([]);

  await old.type(old.typed() + ", and the rest");
  expect([...disk.values()].join()).toContain("Half a line, and the rest");
  await old.save();
  expect(kept()).toEqual(typed);
});
