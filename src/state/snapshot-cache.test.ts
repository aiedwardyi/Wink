import { describe, expect, it, vi } from "vitest";

import { readSnapshotCache, SNAPSHOT_CACHE_KEY, writeSnapshotCache } from "./snapshot-cache";
import { loadSidebarOrder } from "@/lib/sidebar-preferences";
import { sidebarOrderedItems } from "@/lib/sidebar-order";
import { listedRuns, rosterChip, workerRuns } from "@/lib/worker-runs";
import { initialState, previewMessages, reducer, type Bot, type Group, type Message, type Task } from "./store";
import { cachedTail } from "./store-transforms";

const redactions = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../server/redact.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/redact.ts")>();
  return { ...actual, redactSecrets: (value: unknown) => (redactions.count++, actual.redactSecrets(value)) };
});

const KEY = "sk-proj-abcdefghijklmnop1234567890";

class MemoryStorage {
  items = new Map<string, string>();
  getItem(key: string) {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.items.set(key, value);
  }
  removeItem(key: string) {
    this.items.delete(key);
  }
}

const storage = () => new MemoryStorage() as unknown as Storage & MemoryStorage;

const bot = (messages: Message[]) =>
  ({ id: "b1", threadId: "t1", name: "Scout", unread: false, color: "blue", messages }) as unknown as Bot;

describe("snapshot cache", () => {
  it("redacts secrets from every cached message, user rows included", () => {
    const local = storage();
    const message: Message = { id: "m1", at: 1, role: "user", kind: "text", text: `my key is ${KEY}` };
    writeSnapshotCache({ bots: [bot([message])], groups: [], selectedId: "b1" }, local);
    expect(local.getItem(SNAPSHOT_CACHE_KEY)).not.toContain(KEY);
    expect(readSnapshotCache(local)?.bots[0].messages[0].text).toMatch(/^my key is «redacted \d+ chars»$/);
    expect(message.text).toContain(KEY);
  });

  it("redacts only the messages that are new since the last save", () => {
    const local = storage();
    const kept = [1, 2, 3].map((i): Message => ({ id: `m${i}`, at: i, role: "bot", kind: "text", text: `step ${i} ${KEY}` }));
    writeSnapshotCache({ bots: [bot(kept)], groups: [], selectedId: "b1" }, local);
    redactions.count = 0;
    const fresh: Message = { id: "m4", at: 4, role: "bot", kind: "text", text: `step 4 ${KEY}` };
    writeSnapshotCache({ bots: [bot([...kept, fresh])], groups: [], selectedId: "b1" }, local);
    // a save lands a beat after every chat open, inside the first scroll
    expect(redactions.count).toBe(1);
    expect(local.getItem(SNAPSHOT_CACHE_KEY)).not.toContain(KEY);
    const texts = readSnapshotCache(local)?.bots[0].messages.map((m) => m.text?.replace(/\d+ chars/, "n chars"));
    expect(texts).toEqual([1, 2, 3, 4].map((i) => `step ${i} «redacted n chars»`));
  });

  it("throws on a message edited in place after a save, which would skip its redaction", () => {
    const message: Message = { id: "m1", at: 1, role: "bot", kind: "activity", tool: { name: "Read", summary: "notes.md", ok: true } };
    writeSnapshotCache({ bots: [bot([message])], groups: [], selectedId: "b1" }, storage());
    expect(() => Object.assign(message, { text: `my key is ${KEY}` })).toThrow(TypeError);
    expect(() => Object.assign(message.tool!, { summary: KEY })).toThrow(TypeError);
  });

  it("keeps the profile for the next paint and drops a malformed one", () => {
    const local = storage();
    const profile = { name: "Ada", email: "", avatarUrl: "/api/attachments/ada.png" };
    writeSnapshotCache({ bots: [], groups: [], selectedId: "", profile }, local);
    expect(readSnapshotCache(local)?.profile).toEqual(profile);
    local.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ bots: [], groups: [], selectedId: "", profile: { name: 7 } }));
    expect(readSnapshotCache(local)).toBeNull();
  });

  it("drops an old unredacted cache on read", () => {
    const local = storage();
    const message: Message = { id: "m1", at: 1, role: "user", kind: "text", text: KEY };
    local.setItem("omb-snapshot", JSON.stringify({ bots: [bot([message])], groups: [], selectedId: "b1" }));
    expect(readSnapshotCache(local)).toBeNull();
    expect(local.getItem("omb-snapshot")).toBeNull();
  });
});

describe("snapshot cache on a full store", () => {
  it("keeps both chats offline when a running reply alone exceeds the quota", () => {
    const full = storage();
    const setItem = full.setItem.bind(full);
    full.setItem = (key, value) => {
      if (value.length > 15_000) throw new DOMException("Full", "QuotaExceededError");
      setItem(key, value);
    };
    const bots = [bot([{ id: "q", at: 1, role: "user", kind: "text", text: "Hello" }]), { ...bot([]), id: "b2", threadId: "t2", name: "Ada" }];
    writeSnapshotCache({ bots, groups: [], selectedId: "b1", live: { t1: "word ".repeat(4_000) } }, full);
    const saved = readSnapshotCache(full);
    expect(saved?.bots).toEqual(bots);
    expect(saved?.live).toBeUndefined();
  });

  it("keeps all three histories before an earlier approval when space runs out", () => {
    const full = storage();
    const setItem = full.setItem.bind(full);
    full.setItem = (key, value) => {
      if (value.length > 16_750) throw new DOMException("Full", "QuotaExceededError");
      setItem(key, value);
    };
    const messages = Array.from({ length: 50 }, (_, at): Message => ({ id: String(at), at, role: "bot", kind: "text", text: "Update " + at }));
    const earlierRequests: Message[] = [{ id: "read", at: -1, role: "bot", kind: "options", card: { title: "Read file?", requestId: "read", subtitle: "folder/".repeat(1_100), options: ["Allow", "Deny"] } }];
    const bots = [bot(messages), { ...bot(messages), id: "b2", threadId: "t2", earlierRequests }];
    const room: Group = { id: "g1", threadId: "tg1", name: "Crew", memberIds: ["b1", "b2"], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 0, messages };
    writeSnapshotCache({ bots, groups: [room], selectedId: "b1", live: { t1: "word ".repeat(4_000) } }, full);
    const saved = readSnapshotCache(full)!;
    expect([...saved.bots, ...saved.groups].map(chat => chat.messages.length)).toEqual([50, 50, 50]);
  });

  it("still saves the bot list and profile when the whole snapshot is over quota", () => {
    const full = storage();
    const setItem = full.setItem.bind(full);
    full.setItem = (key: string, value: string) => {
      if (value.length > 20_000) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      setItem(key, value);
    };
    const chat = (id: string): Bot => ({
      ...bot(Array.from({ length: 50 }, (_, i): Message => ({ id: `${id}-m${i}`, at: i, role: "bot", kind: "text", text: "word ".repeat(100) }))),
      id,
      threadId: `t-${id}`,
      name: `Bot ${id}`,
    });
    const profile = { name: "Edward", email: "e@example.com", avatarUrl: "/api/attachments/me.webp" };
    writeSnapshotCache({ bots: [chat("a"), chat("b"), chat("c")], groups: [], selectedId: "a", profile }, full);
    const saved = readSnapshotCache(full);
    expect(saved?.bots.map((b) => b.name)).toEqual(["Bot a", "Bot b", "Bot c"]);
    expect(saved?.profile).toEqual(profile);
    expect(saved?.bots[0].messages.at(-1)?.id).toBe("a-m49");
  });

  it("gives up task lists before the bot list when even empty chats do not fit", () => {
    const full = storage();
    const setItem = full.setItem.bind(full);
    full.setItem = (key: string, value: string) => {
      if (value.length > 20_000) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      setItem(key, value);
    };
    const tasks = Array.from({ length: 300 }, (_, i): Task => ({ threadId: `t-${i}`, title: `Look into the build that broke on step ${i}`, createdAt: i }));
    const busy: Bot = { ...bot([]), tasks };
    const profile = { name: "Edward", email: "e@example.com" };
    writeSnapshotCache({ bots: [busy, { ...busy, id: "b2", threadId: "t2", name: "Ada" }], groups: [], selectedId: "b1", profile }, full);
    const saved = readSnapshotCache(full);
    expect(saved?.bots.map((b) => b.name)).toEqual(["Scout", "Ada"]);
    expect(saved?.profile).toEqual(profile);
  });

  it("gives up a group's task list too before the bot list", () => {
    const full = storage();
    const setItem = full.setItem.bind(full);
    full.setItem = (key: string, value: string) => {
      if (value.length > 20_000) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      setItem(key, value);
    };
    const tasks = Array.from({ length: 300 }, (_, i) => ({ threadId: `t-${i}`, title: `Look into the build that broke on step ${i}`, createdAt: i }));
    const room: Group = { id: "g1", threadId: "tg1", name: "Crew", memberIds: ["b1"], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 0, messages: [], tasks };
    writeSnapshotCache({ bots: [{ ...bot([]), name: "Ada" }], groups: [room], selectedId: "b1" }, full);
    const saved = readSnapshotCache(full);
    expect(saved?.bots.map((b) => b.name)).toEqual(["Ada"]);
    expect(saved?.groups.map((g) => g.name)).toEqual(["Crew"]);
  });
});

describe("worker status after restoring a 50-message snapshot", () => {
  const sessionId = "abc00001-1111-4222-8333-444455556666";
  const label = "Review | Astra | high";
  const note = (id: string, at: number, text: string): Message => ({
    id, at, role: "bot", kind: "note", text: "[pane abc00001] [" + label + "] from Worker (fixture): " + text,
  });
  const ask: Message = { ...note("ask", 7, "PERMISSION: Review"), workerPermission: "open", workerSessionId: sessionId };
  const close: Message = { ...note("close", 251, "PERMISSION CLOSED: Done"), workerPermission: "closed", workerSessionId: sessionId };
  const resume: Message = { id: "resume", at: 252, role: "bot", kind: "launch", text: "Resumed " + label + "\nSession: " + sessionId + "\nSubmitted: 251" };
  const launch: Message = { ...resume, id: "launch", at: 1, text: "Launched " + label + "\nSession: " + sessionId };
  const done = note("done", 2, "DONE Review branch=local sha=12345678 dirty=no\nPlain: Review complete.\nPrivate detail");
  const plain = note("plain", 3, "Review complete.");
  const update = (i: number): Message => ({ id: "t" + i, role: "bot", kind: "text", text: "Progress", at: 10 + i });
  const view = (b: Bot) => {
    const chip = rosterChip(workerRuns(previewMessages(b), b.workerPermissions), [{ sessionId, label }]);
    return { state: listedRuns(chip.runs, chip.livePanes, chip.paneLabels)[0]?.state, actions: [...chip.permissionPanes] };
  };
  function hydrate(rows: Message[], workerPermissions: Message[]) {
    const messages = rows.map((row, i) => ({ ...row, parentId: rows[i - 1]?.id ?? "previous" }));
    const chat = { ...bot(messages), hasMore: true, workerPermissions, activeLeafId: messages.at(-1)!.id };
    return reducer(initialState, { type: "hydrate", bots: [chat], groups: [], sidebarOrder: loadSidebarOrder(null) });
  }
  function restore(chat: Bot) {
    const local = storage();
    const messages = cachedTail(previewMessages(chat));
    writeSnapshotCache({ bots: [{ ...chat, messages }], groups: [], selectedId: chat.id }, local);
    return readSnapshotCache(local)!.bots[0]!;
  }

  it("keeps an offscreen worker's chat in place through waits, resumes and completion", () => {
    const sidebarOrder = loadSidebarOrder(null);
    const first = { ...bot([update(0)]), id: "b2", threadId: "t2" };
    let state = reducer(initialState, { type: "hydrate", bots: [first, bot([])], groups: [], sidebarOrder });
    for (const row of [launch, ask, close, resume, { ...done, at: 253, workerSessionId: sessionId }]) {
      const message = { ...row, parentId: state.bots[1]!.activeLeafId ?? null };
      state = reducer(state, { type: "messageAdded", threadId: "t1", message });
      expect(sidebarOrderedItems(state.bots, state.groups, sidebarOrder).map(item => item.id)).toEqual(["b2", "b1"]);
      expect(state.bots[1]!.unread).toBe(false);
    }
  });

  it.each(["close", "resume", "open", "reopen", "plain"])("matches live after %s, including the boundary request ID", kind => {
    let state = kind === "plain" ? hydrate([launch, done, plain], []) : hydrate(Array.from({ length: 200 }, (_, i) => update(i)), [ask]);
    const add = (row: Message) => {
      const chat = state.bots[0]!;
      state = reducer(state, { type: "messageAdded", threadId: chat.threadId, message: { ...row, parentId: chat.activeLeafId } });
    };
    if (kind === "close" || kind === "reopen") add(close);
    if (kind === "resume") add(resume);
    if (kind === "reopen") add({ ...ask, id: "new", at: 253 });
    const waiting = kind === "open" || kind === "reopen";
    for (let i = 0; i <= 251; i++) {
      if (i) add(update(300 + i));
      if (![0, 49, 50, 251].includes(i)) continue;
      const live = state.bots[0]!;
      const cached = restore(live);
      expect(cached.messages.length).toBeLessThanOrEqual(50);
      expect(view(live)).toEqual({ state: waiting ? "waiting" : kind === "plain" ? "done" : "working", actions: waiting ? [sessionId] : [] });
      expect.soft(view(cached), kind + " after " + i).toEqual(view(live));
      if (i >= 50) {
        expect.soft(cached.workerPermissions?.filter(m => m.workerPermission === "open").map(m => m.id) ?? [])
          .toEqual(waiting ? [kind === "open" ? "ask" : "new"] : []);
        expect(JSON.stringify(cached)).not.toContain("Private detail");
      }
    }
  });

  it("drops an evicted report when a patch replaces it with progress", () => {
    let state = hydrate([launch, done, plain, ...Array.from({ length: 55 }, (_, i) => update(i))], []);
    expect(view(restore(state.bots[0]!)).state).toBe("done");
    state = reducer(state, { type: "messagePatched", threadId: "t1", message: { ...note("done", 2, "Working"), parentId: launch.id } });
    const current = state.bots[0]!;
    expect(view(current).state).toBe("working");
    expect(view(restore(current)).state).toBe("working");
  });

  it("replaces an off-page report header without caching its body", () => {
    const prior = { ...done, workerSessionId: sessionId };
    const rows = Array.from({ length: 260 }, (_, i) => update(i));
    const changed = { ...prior, text: prior.text!.replace("DONE", "FAIL") };
    const state = reducer(hydrate(rows, [prior]), { type: "messagePatched", threadId: "t1", message: changed });
    const current = state.bots[0]!;
    expect(view(current).state).toBe("failed");
    const cached = restore(current);
    expect(view(cached)).toEqual(view(current));
    expect(JSON.stringify(cached)).not.toContain("Private detail");
  });

  it("uses only the selected branch when a page replaces the visible thread", () => {
    const loaded = hydrate([launch, done, plain, ...Array.from({ length: 55 }, (_, i) => update(i))], []).bots[0]!;
    const frame = { ...loaded, workerPermissions: undefined, threadId: "new",
      messages: [...loaded.messages, { ...ask, id: "elsewhere", parentId: launch.id }] };
    const next = reducer(hydrate([ask], [ask]), { type: "botPatched", bot: frame }).bots[0]!;
    expect(view(next).state).toBe("done");
    expect(view(restore(next))).toEqual(view(next));
  });

  it("does not read old message text to build a cache projection", () => {
    const unread = { ...plain, id: "older", get text(): string { throw Error("read beyond the worker page"); } };
    const messages = [unread, ...Array.from({ length: 1000 }, (_, i) => update(i)), launch, done, plain];
    const chat = reducer(initialState, { type: "hydrate", bots: [bot(messages)], groups: [], sidebarOrder: loadSidebarOrder(null) }).bots[0]!;
    expect(view(restore(chat)).state).toBe("done");
  });

  it("keeps ambiguous waits read-only across eviction", () => {
    const projected = { ...ask, workerSessionId: null };
    const chat = hydrate(Array.from({ length: 55 }, (_, i) => update(i)), [projected]).bots[0]!;
    expect(view(restore(chat))).toEqual(view(chat));
    expect(view(chat).actions).toEqual([]);
  });
});
