import { describe, expect, it, vi } from "vitest";

import { readSnapshotCache, SNAPSHOT_CACHE_KEY, writeSnapshotCache } from "./snapshot-cache";
import type { Bot, Group, Message, Task } from "./store";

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

  it("finding 12 discards transcript facts and quotes that could duplicate an off-page secret", () => {
    const local = storage();
    const prompt: Message = { id: "prompt", at: 1, role: "user", kind: "text", text: KEY };
    const chat = {
      ...bot([]), quickQuotes: { answer: prompt },
      facts: {
        firstPrompt: prompt, lastPrompt: prompt, quickQuotes: { answer: prompt },
        questions: [], questionStatuses: {}, hasRequest: false, requests: [], workerRows: [], memoryReceipts: [], unread: 1,
      },
    };
    local.setItem("omb-snapshot-v2", JSON.stringify({ bots: [chat], groups: [], selectedId: "b1" }));
    writeSnapshotCache({ bots: [chat], groups: [], selectedId: "b1" }, local);
    expect(local.getItem(SNAPSHOT_CACHE_KEY)).not.toContain(KEY);
    expect(readSnapshotCache(local)?.bots[0]).not.toHaveProperty("facts");
    expect(local.getItem("omb-snapshot-v2")).toBeNull();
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
