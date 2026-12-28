import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import type { Message } from "./store.ts";
import { removeTestData, testHome } from "./testing/test-home.ts";
import { syncContentHash } from "./thread-sync-v2-engine.ts";
import { ThreadSyncV2, type SealCrash, type SyncHead, type SyncOptions } from "./thread-sync-v2.ts";

const roots: string[] = [];
const clients: ThreadSyncV2[] = [];
const scope = { botSyncId: "bot", threadId: "thread" };
const msg = (id: string, text: string, extra: Partial<Message> = {}): Message => ({ id, role: "user", kind: "text", at: 1, text, parentId: null, ...extra });

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  for (const root of roots.splice(0)) removeTestData(root);
});

function temp(): string {
  const root = mkdtempSync(join(testHome(), "sync-v2-"));
  roots.push(root);
  return root;
}

function pc(folder: string, deviceId: string, headBytes = 4096, dataDir = temp()) {
  const options: SyncOptions = { folder, dataDir, deviceId, headBytes };
  const client = new ThreadSyncV2(options);
  clients.push(client);
  return { client, options };
}

async function writerDir(client: ThreadSyncV2, folder: string): Promise<string> {
  return join(folder, "threads-v2", scope.botSyncId, scope.threadId, (await client.state(scope)).writerId);
}

async function put(client: ThreadSyncV2, id: string, text: string, extra: Partial<Message> = {}) {
  return client.commit(scope, [{ kind: "row", value: msg(id, text, extra) }]);
}

async function rows(client: ThreadSyncV2): Promise<Message[]> {
  return (await client.scan(scope.threadId)).messages;
}

async function chain(client: ThreadSyncV2, ids: string[], parentId: string | null = null, at = 1) {
  for (const id of ids) {
    await put(client, id, id, { parentId, at });
    parentId = id;
  }
}

async function topHead(client: ThreadSyncV2) {
  return (await client.variants(scope, "head"))[0].version.value;
}

async function converge(...peers: ThreadSyncV2[]): Promise<void> {
  for (const peer of peers) await peer.flush(scope);
  for (const peer of peers) await peer.pull(scope);
}

describe("thread sync v2", () => {
  it("tool detail passes existing sync validation and message-store parsing unchanged", async () => {
    const { buildToolDetail } = await import("../shared/tool-detail.ts");
    const { redactSecretsInText } = await import("./redact.ts");
    const { applySyncedRows, closeMessageDb, readThread } = await import("./message-db.ts");
    const { ensureDirs } = await import("./config.ts");
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    const detail = buildToolDetail({ input: "echo hi", output: "hi\nsecond\nthird\nfourth" }, redactSecretsInText);
    const row = msg("tool", "", { role: "bot", kind: "activity", tool: { name: "Bash", ok: true, detail } });
    const json = JSON.stringify(row);
    await a.commit(scope, [{ kind: "row", value: row }]);
    await converge(a, b);
    const received = await rows(b);
    expect(received).toEqual([row]);
    expect(JSON.stringify(received[0])).toBe(json);
    ensureDirs();
    applySyncedRows("tool-compat", received, "tool");
    closeMessageDb();
    const stored = readThread("tool-compat", join(temp(), "missing.json"));
    expect(stored.messages).toEqual([row]);
    expect(JSON.stringify(stored.messages[0])).toBe(json);
    expect(await b.variants(scope, "row", "tool")).toHaveLength(1);
  });

  it("keeps an unknown tool verb on a synced row", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    const row = msg("verb", "", { role: "bot", kind: "activity", tool: { name: "git status", ok: true, verb: "Bash" } });
    await a.commit(scope, [{ kind: "row", value: row }]);
    await converge(a, b);
    expect(await rows(b)).toEqual([row]);
  });

  it("tool detail safety scrubs raw previews before sync export", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    const row = msg("preview", "unchanged", { tool: { name: "Bash", detail: { output: ["Cookie: session=SyncBoundaryCanary987654321"] } } });
    await a.commit(scope, [{ kind: "row", value: row }]);
    await a.flush(scope);
    const wire = readFileSync(join(await writerDir(a, folder), "head.json"), "utf8");
    expect(wire).not.toContain("SyncBoundaryCanary");
    await b.pull(scope);
    expect(JSON.stringify(await rows(b))).not.toContain("SyncBoundaryCanary");
    expect((await rows(b))[0].text).toBe("unchanged");
  });

  it("tool detail safety scrubs an old peer before storage and preserves wire identity", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const peer = pc(folder, "b");
    await a.commit(scope, [{ kind: "row", value: msg("preview", "unchanged") }]);
    await a.flush(scope);
    const path = join(await writerDir(a, folder), "head.json");
    const raw = readFileSync(path, "utf8").replace('"text":"unchanged"', '"text":"unchanged","tool":{"name":"Edit","detail":{"input":"cert.pem","diff":["+SyncPrivateBody987654321"]}}');
    writeFileSync(path, raw);
    expect((await peer.client.pull(scope)).rejected).toBe(0);
    const database = new DatabaseSync(join(peer.options.dataDir, "messages.db"));
    try {
      expect(JSON.stringify(database.prepare("SELECT json FROM messages").all())).not.toContain("SyncPrivateBody");
      expect(JSON.stringify(database.prepare("SELECT json FROM sync_v2_frontier").all())).not.toContain("SyncPrivateBody");
      expect(JSON.stringify(database.prepare("SELECT json FROM sync_v2_packets").all())).not.toContain("SyncPrivateBody");
    } finally {
      database.close();
    }
    expect((await peer.client.pull(scope)).rejected).toBe(0);
    expect(JSON.stringify(await peer.client.variants(scope, "row", "preview"))).not.toContain("SyncPrivateBody");
    expect(readFileSync(path, "utf8")).toBe(raw);
  });

  it("orders legacy main heads by timestamp then id and preserves native selection", async () => {
    const client = pc(temp(), "a").client;
    const main = { sourceHash: "a".repeat(64), source: "main" as const };
    const conflict = { sourceHash: "b".repeat(64), source: "conflict" as const };
    for (const [id, at, legacy] of [["z", 2, main], ["a", 2, main], ["later", 3, main], ["parked", 1000, conflict]] as const) {
      await client.recover(scope, [{ kind: "row", value: msg(id, id, { at }), legacy }, { kind: "head", value: id, legacy }]);
      expect((await client.variants(scope, "head"))[0].version.value).toBe(at === 2 ? "z" : "later");
    }
    await client.commit(scope, [{ kind: "head", value: "a" }]);
    await client.recover(scope, [{ kind: "row", value: msg("newest", "newest", { at: 2000 }), legacy: main }, { kind: "head", value: "newest", legacy: main }]);
    expect((await client.variants(scope, "head"))[0].version.value).toBe("a");
    expect(await rows(client)).toHaveLength(5);
  });

  it("uses backfilled conflict provenance instead of an old unclassified duplicate", async () => {
    const client = pc(temp(), "a").client;
    const legacy = { sourceHash: "a".repeat(64) };
    await client.recover(scope, [{ kind: "row", value: msg("old", "old"), legacy }, { kind: "head", value: "old", legacy }]);
    const conflict = { ...legacy, source: "conflict" as const };
    await client.recover(scope, [{ kind: "head", value: "old", legacy: conflict }]);
    await client.recover(scope, [{ kind: "row", value: msg("new", "new", { at: 2 }), legacy: conflict }, { kind: "head", value: "new", legacy: conflict }]);
    expect((await client.variants(scope, "head"))[0].version.value).toBe("new");
  });

  it("backfills an already published local legacy head without rewriting its packets", async () => {
    const folder = temp();
    const dataDir = temp();
    const first = pc(folder, "a", 4096, dataDir).client;
    const legacy = { sourceHash: syncContentHash({ device: "a", thread: "thread" }) };
    await first.recover(scope, [{ kind: "row", value: msg("main", "main"), legacy }, { kind: "head", value: "main", legacy }]);
    await first.flush(scope);
    const original = (await first.variants(scope, "head"))[0];
    await first.close();
    clients.splice(clients.indexOf(first), 1);
    const restarted = pc(folder, "a", 4096, dataDir).client;
    const heads = await restarted.variants(scope, "head");
    expect(heads).toContainEqual(original);
    expect(heads.some((item) => item.version.legacy?.source === "main")).toBe(true);
    const conflict = { sourceHash: "b".repeat(64), source: "conflict" as const };
    await restarted.recover(scope, [{ kind: "row", value: msg("parked", "parked", { at: 1000 }), legacy: conflict }, { kind: "head", value: "parked", legacy: conflict }]);
    expect((await restarted.variants(scope, "head"))[0].version.value).toBe("main");
  });

  it("backfills a local snapshot even when its original head publication was deduplicated", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const dataDir = temp();
    const b = pc(folder, "b", 4096, dataDir).client;
    const legacy = { sourceHash: "a".repeat(64) };
    const message = msg("main", "main");
    await a.recover(scope, [{ kind: "row", value: message, legacy }, { kind: "head", value: "main", legacy }]);
    await a.flush(scope);
    await b.pull(scope);
    expect((await b.state(scope)).outbox).toBe(0);
    await b.close();
    clients.splice(clients.indexOf(b), 1);
    const db = new DatabaseSync(join(dataDir, "messages.db"));
    try {
      db.prepare("INSERT INTO sync_v2_migration(thread, bot, phase, metadata, head) VALUES ('thread', 'bot', 'done', ?, ?)")
        .run(JSON.stringify({ title: "Chat", createdAt: 1 }), JSON.stringify("main"));
      db.prepare("INSERT INTO sync_v2_snapshot VALUES ('thread', 'main', ?)").run(JSON.stringify(message));
    } finally {
      db.close();
    }
    const restarted = pc(folder, "b", 4096, dataDir).client;
    expect((await restarted.variants(scope, "head")).some((item) => item.version.legacy?.source === "main")).toBe(true);
    expect((await restarted.state(scope)).outbox).toBe(1);
  });

  it("unions split roots and keeps publishing beside the existing writer head", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    await put(a, "a", "first");
    await a.flush(scope);
    renameSync(join(folder, "threads-v2"), join(folder, "threads-v2 (1)"));
    mkdirSync(join(folder, "threads-v2"));
    await put(b, "b", "second");
    await b.flush(scope);
    await b.pull(scope);
    expect((await rows(b)).map((row) => row.id).sort()).toEqual(["a", "b"]);
    const writer = (await a.state(scope)).writerId;
    mkdirSync(join(folder, "threads-v2", "bot", "thread", writer));
    await put(a, "a2", "later");
    await a.flush(scope);
    expect(existsSync(join(folder, "threads-v2", "bot", "thread", writer, "head.json"))).toBe(false);
    expect((await b.pull(scope)).rejected).toBe(0);
    expect((await rows(b)).map((row) => row.id).sort()).toEqual(["a", "a2", "b"]);
    const onlyDuplicate = { botSyncId: "bot", threadId: "duplicate" };
    await a.commit(onlyDuplicate, [{ kind: "row", value: msg("m", "duplicate") }]);
    await a.flush(onlyDuplicate);
    renameSync(join(folder, "threads-v2", "bot", "duplicate"), join(folder, "threads-v2 (1)", "bot", "duplicate"));
    expect(await b.threads("bot")).toContain("duplicate");
  });

  it.each(["folder", "file"])("applies the highest-generation head first when a %s was copied", async (copy) => {
    const folder = temp();
    const author = pc(folder, "a").client;
    const reader = pc(folder, "b").client;
    await put(author, "m", "older");
    await author.flush(scope);
    const canonical = join(await writerDir(author, folder), "head.json");
    const older = readFileSync(canonical, "utf8");
    const newer: SyncHead = JSON.parse(older);
    const packet = newer.versions[0];
    if (packet.kind !== "row") throw new Error("Expected a row packet");
    newer.generation++;
    newer.versions = [{ ...packet, value: msg("m", "newer") }];
    const duplicate = copy === "folder"
      ? canonical.replace(join(folder, "threads-v2"), join(folder, "threads-v2 (1)"))
      : join(await writerDir(author, folder), "head (1).json");
    mkdirSync(dirname(duplicate), { recursive: true });
    writeFileSync(duplicate, JSON.stringify(newer));
    expect((await reader.pull(scope)).heads?.[0].hash).toBeDefined();
    expect(await rows(reader)).toEqual([msg("m", "newer")]);
    expect(readFileSync(canonical, "utf8")).toBe(older);
  });

  it("recovers a missing sealed packet from an older head", async () => {
    const folder = temp();
    const author = pc(folder, "a").client;
    const reader = pc(folder, "b").client;
    await put(author, "first", "from the older head");
    await author.flush(scope);
    const path = join(await writerDir(author, folder), "head.json");
    const older = readFileSync(path);
    await put(author, "second", "from the newer head");
    await author.flush(scope);
    const newer: SyncHead = JSON.parse(readFileSync(path, "utf8"));
    const copy = path.replace(join(folder, "threads-v2"), join(folder, "threads-v2 (1)"));
    mkdirSync(dirname(copy), { recursive: true });
    writeFileSync(copy, JSON.stringify({ ...newer, sealedThrough: 1, firstSeq: 2, versions: newer.versions.slice(1) }));
    writeFileSync(path, older);
    const result = await reader.pull(scope);
    expect(await rows(reader)).toEqual([msg("first", "from the older head"), msg("second", "from the newer head")]);
    expect(result.heads).toEqual([expect.objectContaining({ lastSeq: 2 }), expect.objectContaining({ lastSeq: 1, older: true })]);

    expect((await reader.pull(scope)).rowsTouched).toBe(0);
    expect(await rows(reader)).toHaveLength(2);

    const fresh = pc(folder, "c").client;
    const overlap = { ...newer.versions[1], value: msg("second", "conflicting older bytes") };
    writeFileSync(path, JSON.stringify({ ...newer, generation: newer.generation - 1, versions: [newer.versions[0], overlap] }));
    expect(await fresh.pull(scope)).toMatchObject({ quarantined: 1, rowsTouched: 2 });
    expect(await rows(fresh)).toEqual(await rows(reader));
  });

  it("quarantines a conflicting segment from a duplicate root and applies the head", async () => {
    const folder = temp();
    const author = pc(folder, "a").client;
    const reader = pc(folder, "b").client;
    await put(author, "first", "original");
    await put(author, "second", "new message");
    await author.flush(scope);
    const dir = await writerDir(author, folder);
    const head: SyncHead = JSON.parse(readFileSync(join(dir, "head.json"), "utf8"));
    const packet = { ...head.versions[0], value: msg("first", "conflicting segment") };
    const copy = dir.replace(join(folder, "threads-v2"), join(folder, "threads-v2 (1)"));
    mkdirSync(copy, { recursive: true });
    renameSync(join(dir, "head.json"), join(copy, "head.json"));
    writeFileSync(join(dir, "seg-1-1.json.gz"), gzipSync(JSON.stringify({ ...head, lastSeq: 1, versions: [packet] })));
    const result = await reader.pull(scope);
    expect(await rows(reader)).toEqual([msg("first", "original"), msg("second", "new message")]);
    expect(result).toMatchObject({ quarantined: 1, rejected: 1 });
    expect(result.heads?.[0].refused).toBeUndefined();
  });

  it("skips a numbered head with malformed recorded details and applies the canonical head", async () => {
    const folder = temp();
    const author = pc(folder, "a").client;
    const reader = pc(folder, "b").client;
    await put(author, "first", "healthy");
    await author.flush(scope);
    const dir = await writerDir(author, folder);
    const head: SyncHead = JSON.parse(readFileSync(join(dir, "head.json"), "utf8"));
    const packet = { ...head.versions[0], value: { ...msg("first", "malformed"), recorded: {} } };
    writeFileSync(join(dir, "head (1).json"), JSON.stringify({ ...head, generation: head.generation + 1, versions: [packet] }));
    expect(await reader.pull(scope)).toMatchObject({ rejected: 1, rowsTouched: 1 });
    expect(await rows(reader)).toEqual([msg("first", "healthy")]);
  });

  it("selects the descendant legacy head after its rows arrive without reporting an edit conflict", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    const legacy = { sourceHash: "c".repeat(64) };
    await a.recover(scope, [{ kind: "head", value: "new", legacy }]);
    await b.recover(scope, [
      { kind: "row", value: msg("old", "old"), legacy },
      { kind: "head", value: "old", legacy },
    ]);
    await converge(a, b);
    await a.recover(scope, [{ kind: "row", value: msg("new", "new", { parentId: "old" }), legacy }]);
    await converge(a, b);
    for (const peer of [a, b]) {
      expect((await peer.variants(scope, "head"))[0].version.value).toBe("new");
    }
    for (const peer of [a, b]) {
      expect((await peer.changes(scope)).some((change) => change.conflict)).toBe(false);
    }
  });

  it("deduplicates equal recovery versions published concurrently", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    const recovery = { kind: "row" as const, value: msg("m", "same"), legacy: { sourceHash: "b".repeat(64) } };
    await a.recover(scope, [recovery]);
    await b.recover(scope, [recovery]);
    await converge(a, b);
    for (const peer of [a, b]) {
      expect(await peer.variants(scope, "row", "m")).toHaveLength(1);
      expect(await rows(peer)).toHaveLength(1);
    }
  });

  it("recovers unknown legacy variants without overwriting v2 rows or heads", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    await put(a, "m", "native");
    await a.commit(scope, [{ kind: "head", value: "m" }]);
    await converge(a, b);
    const legacy = { sourceHash: "a".repeat(64), stamp: "1:old" };
    await b.recover(scope, [
      { kind: "row", value: msg("m", "old"), legacy },
      { kind: "row", value: msg("offline", "unseen"), legacy },
      { kind: "head", value: "offline", legacy },
      { kind: "delete", value: { deletedAt: 1 }, legacy },
    ]);
    await converge(a, b);
    for (const peer of [a, b]) {
      expect((await rows(peer)).map((row) => row.text).sort()).toEqual(["native", "unseen"]);
      expect((await peer.scan("thread")).messages).toHaveLength(2);
      const variants = await peer.variants(scope, "row", "m");
      expect(variants).toHaveLength(2);
      expect(variants.find((item) => item.version.legacy)?.version).toMatchObject({ seen: {}, baseStamp: null, legacy });
      expect((await peer.variants(scope, "head"))[0].version.value).toBe("m");
      expect((await peer.state(scope)).deleted).toBe(false);
    }
    const before = (await b.state(scope)).outbox;
    await b.recover(scope, [{ kind: "row", value: { text: "native", ...msg("m", "native") }, legacy }]);
    expect((await b.state(scope)).outbox).toBe(before);
  });

  it("keeps concurrent edits on three independent PCs and resolves only with captured ancestry", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    const c = pc(folder, "c").client;
    await put(a, "m", "base");
    await converge(a, b, c);
    await put(a, "m", "a edit");
    await put(b, "m", "b edit");
    await put(c, "m", "offline c");
    await converge(a, b);
    expect(await a.variants(scope, "row", "m")).toHaveLength(2);
    await converge(c, a, b);
    for (const peer of [a, b, c]) {
      expect((await peer.variants(scope, "row", "m")).map((item) => item.version.value)).toEqual(expect.arrayContaining([
        expect.objectContaining({ text: "a edit" }), expect.objectContaining({ text: "b edit" }), expect.objectContaining({ text: "offline c" }),
      ]));
      expect(await rows(peer)).toEqual(await rows(a));
    }
    await put(b, "m", "resolved");
    await converge(b, a, c);
    for (const peer of [a, b, c]) expect(await peer.variants(scope, "row", "m")).toMatchObject([{ version: { value: { text: "resolved" } } }]);
  });

  it("does not lend a later head's ancestry to an older row version", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    const c = pc(folder, "c").client;
    await put(a, "m", "a offline");
    await put(b, "m", "b offline");
    await a.flush(scope);
    await b.pull(scope);
    await put(b, "other", "after seeing a");
    await b.flush(scope);
    await c.pull(scope);
    expect(await c.variants(scope, "row", "m")).toHaveLength(2);
    expect(await c.variants(scope, "row", "other")).toHaveLength(1);
  });

  it("retains metadata, parents and competing branch heads", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    const c = pc(folder, "c").client;
    for (const [peer, id] of [[a, "a"], [b, "b"], [c, "c"]] as const) {
      await peer.commit(scope, [
        { kind: "row", value: msg(id, id, { parentId: "root" }) },
        { kind: "metadata", value: { title: id, createdAt: 1 } },
        { kind: "head", value: id },
      ]);
    }
    await converge(a, b, c);
    for (const peer of [a, b, c]) {
      expect(await peer.variants(scope, "metadata")).toHaveLength(3);
      expect(await peer.variants(scope, "head")).toHaveLength(3);
      expect((await rows(peer)).map((row) => row.parentId)).toEqual(["root", "root", "root"]);
      expect((await peer.changes(scope)).some((change) => change.conflict)).toBe(true);
    }
  });

  it("keeps a reaction-only row's file owner when a third PC imports it", async () => {
    const folder = temp();
    const a = pc(folder, "files-a").client;
    const b = pc(folder, "react-b").client;
    const c = pc(folder, "read-c").client;
    await put(a, "m", "image", { image: "picture.png" });
    await converge(a, b);
    const row = (await rows(b))[0];
    await b.commit(scope, [{ kind: "row", value: { ...row, reactions: [{ emoji: "heart", by: "user" }] } }]);
    await converge(b, c);
    expect(await c.variants(scope, "row", "m")).toMatchObject([{ version: { origin: "files-a", value: { reactions: [{ emoji: "heart", by: "user" }] } } }]);
  });

  it("retains last-good rows across stale, torn and same-stat rewritten heads", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    await put(a, "m", "old");
    await converge(a, b);
    const path = join(await writerDir(a, folder), "head.json");
    const old = readFileSync(path);
    await put(a, "m", "new");
    await converge(a, b);
    const good = readFileSync(path);
    writeFileSync(path, old);
    expect((await b.pull(scope)).rejected).toBe(1);
    expect((await rows(b))[0].text).toBe("new");
    writeFileSync(path, "{\"v\":2,");
    expect((await b.pull(scope)).rejected).toBe(1);
    expect((await rows(b))[0].text).toBe("new");
    await a.flush(scope);
    expect(readFileSync(path)).toEqual(good);
    const stat = statSync(path);
    writeFileSync(path, good.toString().replace('"new"', '"bad"'));
    utimesSync(path, stat.atime, stat.mtime);
    expect((await b.pull(scope)).quarantined).toBe(1);
    expect((await rows(b))[0].text).toBe("new");
  });

  it("waits for delayed segments and applies duplicates only once", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    const c = pc(folder, "c").client;
    for (let i = 0; i < 20; i++) await put(a, `m${i}`, "x".repeat(600));
    const flush = await a.flush(scope);
    expect(flush.headBytes).toBeLessThanOrEqual(4096);
    expect(flush.segments).toBeGreaterThan(0);
    const dir = await writerDir(a, folder);
    const segments = readdirSync(dir).filter((name) => name.startsWith("seg-"));
    const hidden = temp();
    for (const name of segments) renameSync(join(dir, name), join(hidden, name));
    await b.pull(scope);
    await c.pull(scope);
    expect((await b.state(scope)).seen).toEqual({});
    expect(await rows(b)).toEqual([]);
    for (const name of segments.reverse()) {
      renameSync(join(hidden, name), join(dir, name));
      await b.pull(scope);
    }
    await c.pull(scope);
    expect(await rows(b)).toHaveLength(20);
    expect(await rows(c)).toHaveLength(20);
    expect(await b.pull(scope)).toMatchObject({ rowsTouched: 0, sqlRowsTouched: 0, applied: 0 });
  });

  it("quarantines contradictory sequence bytes without replacing an applied value", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    await put(a, "m", "good");
    await converge(a, b);
    const path = join(await writerDir(a, folder), "head.json");
    const head: SyncHead = JSON.parse(readFileSync(path, "utf8"));
    head.generation++;
    head.versions[0].value = msg("m", "bad");
    writeFileSync(path, JSON.stringify(head));
    expect((await b.pull(scope)).quarantined).toBe(1);
    expect((await rows(b))[0].text).toBe("good");
    expect((await b.pull(scope)).quarantined).toBe(0);
    expect((await b.state(scope)).quarantined).toBe(1);
  });

  it("preserves delete/edit races and late offline rows", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    const c = pc(folder, "c").client;
    await put(a, "base", "base");
    await converge(a, b, c);
    await a.commit(scope, [{ kind: "delete", value: { deletedAt: 2 } }]);
    await put(b, "base", "edited offline");
    await put(c, "late", "late offline", { parentId: "base" });
    await converge(a, b, c);
    for (const peer of [a, b, c]) {
      expect(await peer.state(scope)).toMatchObject({ deleted: false, deleteConflicts: 2 });
      expect((await rows(peer)).map((row) => row.text).sort()).toEqual(["edited offline", "late offline"]);
      expect(await peer.variants(scope, "delete")).toHaveLength(1);
      expect((await peer.changes(scope)).some((change) => change.conflict)).toBe(true);
    }
    await c.commit(scope, [{ kind: "delete", value: { deletedAt: 3 } }]);
    await converge(c, a, b);
    for (const peer of [a, b, c]) expect(await peer.state(scope)).toMatchObject({ deleted: true, deleteConflicts: 0 });
    expect(await rows(a)).toHaveLength(2);
  });

  const read = { state: "read", via: "fold", turnId: "turn-1", at: 3 } as const;
  const letter = { groupId: "g", withBotId: "b", withName: "Bo", withColor: "red" };
  it.each<[string, Partial<Message>, boolean]>([
    ["takes last words back", { lastWords: undefined }, true],
    ["ends the turn of a group", { turnEnd: true }, true],
    ["hands a waiting line on", { queued: undefined, steered: true, takenBy: "b" }, true],
    ["hands a quick line on", { quick: { state: "handoff" } }, true],
    ["notes that a letter was read", { comm: { ...letter, read } }, true],
    ["folds a reply", { summarized: true, restated: true, pictures: { "a.png": "b.png" } }, true],
    ["drops an old screen", { png: undefined, mime: "image/png" }, true],
    ["goes on with the reply", { text: "base and more", lastWords: undefined }, false],
    ["answers the card", { card: { title: "Gate", subtitle: "Open it?", options: ["Yes"], askUser: true, answered: "Yes" } }, false],
    ["reacts", { reactions: [{ emoji: "👍", by: "user" }] }, false],
    ["stops the reply", { stopped: true }, false],
    ["takes a line back", { stopped: true, takenBack: true }, false],
  ])("a PC that %s after the chat was deleted elsewhere", async (_does, patch, deleted) => {
    const folder = temp();
    const [a, b] = [pc(folder, "a").client, pc(folder, "b").client];
    const before = { lastWords: "asked", queued: true, png: "pixels", comm: letter, card: { title: "Gate", subtitle: "Open it?", options: ["Yes"], askUser: true } } as const;
    await put(a, "base", "base", { ...before, card: { ...before.card, options: ["Yes"] } });
    await converge(a, b);
    await b.commit(scope, [{ kind: "delete", value: { deletedAt: 2 } }]);
    await put(a, "base", "base", { ...before, card: { ...before.card, options: ["Yes"] }, ...patch });
    await converge(a, b);
    for (const peer of [a, b]) expect(await peer.state(scope)).toMatchObject({ deleted });
  });

  it.each<[string, Partial<Message>, boolean]>([
    ["a note saved to memory", { role: "bot", kind: "activity", tool: { name: "memory.save", ok: true, memoryBotId: "b" } }, true],
    ["a chat made shorter for the model", { role: "bot", kind: "compaction", compaction: { v: 1 } }, true],
    ["a bot's step", { role: "bot", kind: "activity", tool: { name: "Bash", ok: true } }, false],
    ["a line somebody typed", {}, false],
  ])("a PC that adds %s after the chat was deleted elsewhere", async (_line, fields, deleted) => {
    const folder = temp();
    const [a, b] = [pc(folder, "a").client, pc(folder, "b").client];
    await put(a, "base", "base");
    await converge(a, b);
    await b.commit(scope, [{ kind: "delete", value: { deletedAt: 2 } }]);
    await put(a, "late", "late", { parentId: "base", ...fields });
    await converge(a, b);
    for (const peer of [a, b]) expect(await peer.state(scope)).toMatchObject({ deleted });
  });

  it("keeps undated versions concurrent even when their sequence numbers differ", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    const c = pc(folder, "c").client;
    for (let i = 0; i < 8; i++) await put(a, `other${i}`, "unrelated");
    await put(a, "m", "high sequence");
    await put(b, "m", "low sequence");
    await converge(a, b, c);
    for (const peer of [a, b, c]) expect(await peer.variants(scope, "row", "m")).toHaveLength(2);
  });

  it("buffers missing causal dependencies instead of claiming they were applied", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    const c = pc(folder, "c").client;
    await put(a, "base", "base");
    await converge(a, b);
    await put(b, "reply", "reply", { parentId: "base" });
    await b.flush(scope);
    const dir = await writerDir(a, folder);
    const hidden = join(temp(), "head.json");
    renameSync(join(dir, "head.json"), hidden);
    await c.pull(scope);
    expect(await rows(c)).toEqual([]);
    expect((await c.state(scope)).seen).toEqual({});
    renameSync(hidden, join(dir, "head.json"));
    await c.pull(scope);
    expect((await rows(c)).map((row) => row.id)).toEqual(["base", "reply"]);
  });

  it.each([[false], [true]])("saves and takes in more while an update waits for one that is still on its way (all of the other PC's updates at once: %s)", async (atOnce) => {
    const folder = temp();
    const [a, b, c, d] = ["a", "b", "c", "d"].map((id) => pc(folder, id).client);
    const say = (client: ThreadSyncV2, id: string, parentId: string | null, at: number) =>
      client.commit(scope, [{ kind: "row", value: msg(id, id, { parentId, at }) }, { kind: "head", value: id }]);
    await say(a, "start", null, 1);
    await converge(a, b, c, d);
    await say(b, "b1", "start", 3);
    await say(a, "a1", "start", 2);
    await b.flush(scope);
    if (!atOnce) await a.pull(scope);
    await say(c, "c1", "start", 4);
    await c.flush(scope);
    await b.pull(scope);
    await say(b, "c1", "b1", 4);
    const dir = await writerDir(c, folder);
    const hidden = join(temp(), "head.json");
    renameSync(join(dir, "head.json"), hidden);
    const shown = await topHead(a);
    await b.flush(scope);
    await a.pull(scope);
    if (!atOnce) expect(await topHead(a)).toBe(shown);
    await say(d, "d1", "start", 5);
    await d.flush(scope);
    await a.pull(scope);
    expect((await rows(a)).map((row) => row.id)).toContain("d1");
    await say(a, "a2", "a1", 6);
    await a.flush(scope);
    renameSync(hidden, join(dir, "head.json"));
    await converge(a, b, c, d);
    await converge(a, b, c, d);
    for (const peer of [a, b, c, d]) {
      expect((await rows(peer)).map((row) => row.id).sort()).toEqual(["a1", "a2", "b1", "c1", "d1", "start"]);
      expect(await topHead(peer)).toBe(await topHead(a));
    }
  });

  it("shows the head it picks when a PC restates its own below another's line", async () => {
    const folder = temp();
    const [a, b, c] = ["a", "b", "c"].map((id) => pc(folder, id).client);
    const say = (client: ThreadSyncV2, id: string, parentId: string | null, at: number) =>
      client.commit(scope, [{ kind: "row", value: msg(id, id, { parentId, at }) }, { kind: "head", value: id }]);
    await say(a, "start", null, 1);
    await converge(a, b, c);
    await say(c, "c1", "start", 2);
    await say(b, "b1", "start", 3);
    await c.flush(scope);
    await b.pull(scope);
    await say(b, "b1", "c1", 3);
    await say(c, "c2", "start", 4);
    await c.flush(scope);
    await a.pull(scope);
    await b.flush(scope);
    await a.pull(scope);
    expect(await topHead(a)).toBe("c2");
    expect((await a.changes(scope)).findLast(({ kind }) => kind === "head")?.value).toBe("c2");
  });

  it("rolls back every version when a later mutation in the batch fails validation", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    await expect(a.commit(scope, [
      { kind: "row", value: msg("valid", "valid") },
      { kind: "row", value: msg("", "invalid") },
    ])).rejects.toThrow();
    expect(await rows(a)).toEqual([]);
    expect(await a.state(scope)).toMatchObject({ outbox: 0, seen: {} });
    await put(a, "first", "first");
    expect(await a.variants(scope, "row", "first")).toMatchObject([{ version: { seq: 1 } }]);
  });

  it("changes file owner for content edits but keeps it for reordered reaction edits", async () => {
    const folder = temp();
    const a = pc(folder, "files.a").client;
    const b = pc(folder, "files.b").client;
    const c = pc(folder, "files.c").client;
    await put(a, "m", "image", { image: "first.png" });
    await converge(a, b);
    const original = (await rows(b))[0];
    const { text, ...rest } = original;
    await b.commit(scope, [{ kind: "row", value: { text, ...rest, reactions: [{ emoji: "heart", by: "user" }] } }]);
    await converge(b, c);
    expect(await c.variants(scope, "row", "m")).toMatchObject([{ version: { origin: "files.a" } }]);
    await put(b, "m", "replaced", { image: "second.png" });
    await converge(b, c);
    expect(await c.variants(scope, "row", "m")).toMatchObject([{ version: { origin: "files.b" } }]);
  });

  it("does not overwrite conflicting immutable segment bytes on crash recovery", async () => {
    const folder = temp();
    const first = pc(folder, "a");
    const dir = await writerDir(first.client, folder);
    for (let i = 0; i < 12; i++) await put(first.client, `m${i}`, "good".repeat(200));
    await expect(first.client.flush(scope, "after-publish")).rejects.toThrow("exited (91)");
    const segment = readdirSync(dir).find((name) => name.startsWith("seg-"))!;
    const path = join(dir, segment);
    const original = readFileSync(path);
    const altered = gzipSync(gunzipSync(original).toString().replace("good", "evil"));
    writeFileSync(path, altered);
    const a = pc(folder, "a", 4096, first.options.dataDir).client;
    await expect(a.flush(scope)).rejects.toThrow("Immutable segment changed");
    expect(readFileSync(path)).toEqual(altered);
    expect(await a.state(scope)).toMatchObject({ quarantined: 1, outbox: 12 });
    expect(await rows(a)).toHaveLength(12);
    writeFileSync(path, original);
    await a.flush(scope);
    const b = pc(folder, "b").client;
    await b.pull(scope);
    expect(await rows(b)).toHaveLength(12);
  });

  it.each<SealCrash>(["before-publish", "after-publish", "after-journal", "after-trim"])("recovers a worker crash %s", async (crash) => {
    const folder = temp();
    const first = pc(folder, "a");
    const b = pc(folder, "b").client;
    const c = pc(folder, "c").client;
    await put(first.client, "first", "first");
    await converge(first.client, b, c);
    const identity = (await first.client.state(scope)).writerId;
    for (let i = 0; i < 12; i++) await put(first.client, `m${i}`, "x".repeat(700));
    await expect(first.client.flush(scope, crash)).rejects.toThrow("exited (91)");
    await b.pull(scope);
    const a = pc(folder, "a", 4096, first.options.dataDir).client;
    expect((await a.state(scope)).writerId).toBe(identity);
    await converge(a, b, c);
    expect(await rows(b)).toHaveLength(13);
    expect(await rows(c)).toHaveLength(13);
    expect((await b.pull(scope)).applied).toBe(0);
  });

  it.each(["before-commit", "after-commit"] as const)("keeps row writes atomic with the outbox across %s", async (crash) => {
    const folder = temp();
    const first = pc(folder, "a");
    await put(first.client, "base", "base");
    await expect(first.client.commit(scope, [{ kind: "row", value: msg("new", "new") }], crash)).rejects.toThrow("exited (91)");
    const a = pc(folder, "a", 4096, first.options.dataDir).client;
    const b = pc(folder, "b").client;
    await converge(a, b);
    expect(await rows(a)).toHaveLength(crash === "before-commit" ? 1 : 2);
    expect(await rows(b)).toEqual(await rows(a));
    expect((await a.state(scope)).outbox).toBe(crash === "before-commit" ? 1 : 2);
  });

  it("fragments oversized versions without exposing a partial row", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    const c = pc(folder, "c").client;
    const text = "한글🙂".repeat(3000);
    await put(a, "large", text);
    const flushed = await a.flush(scope);
    expect(flushed.headBytes).toBeLessThanOrEqual(4096);
    const dir = await writerDir(a, folder);
    const head = readFileSync(join(dir, "head.json"));
    writeFileSync(join(dir, "head.json"), "torn");
    await b.pull(scope);
    expect(await rows(b)).toEqual([]);
    for (const name of readdirSync(dir).filter((name) => name.startsWith("seg-"))) {
      expect(gunzipSync(readFileSync(join(dir, name))).length).toBeLessThanOrEqual(4096);
    }
    writeFileSync(join(dir, "head.json"), head);
    await b.pull(scope);
    await c.pull(scope);
    expect((await rows(b))[0].text).toBe(text);
    expect((await rows(c))[0].text).toBe(text);
  });

  it("reopens applied progress and cached immutable segments without import echo", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const first = pc(folder, "b");
    for (let i = 0; i < 12; i++) await put(a, `m${i}`, "x".repeat(500));
    await converge(a, first.client);
    await first.client.close();
    const b = pc(folder, "b", 4096, first.options.dataDir).client;
    expect((await b.pull(scope)).applied).toBe(0);
    expect((await b.state(scope)).outbox).toBe(0);
    expect(await rows(b)).toHaveLength(12);
    const dir = await writerDir(a, folder);
    const segment = readdirSync(dir).find((name) => name.startsWith("seg-"))!;
    writeFileSync(join(dir, segment), "unavailable after first read");
    expect((await b.pull(scope)).rejected).toBe(0);
  });

  it("rejects concurrent ownership and path traversal", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    await a.client.state(scope);
    const duplicate = pc(folder, "a", 4096, a.options.dataDir).client;
    await expect(duplicate.state(scope)).rejects.toThrow("locked");
    await expect(a.client.flush({ ...scope, threadId: "../escape" })).rejects.toThrow();
    await expect(a.client.flush({ ...scope, botSyncId: "other" })).rejects.toThrow("another sync bot");
  });

  it("retries torn segments without advancing through their missing range", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    for (let i = 0; i < 10; i++) await put(a, `m${i}`, "x".repeat(700));
    await a.flush(scope);
    const dir = await writerDir(a, folder);
    const segment = readdirSync(dir).find((name) => name.startsWith("seg-1-"))!;
    const bytes = readFileSync(join(dir, segment));
    writeFileSync(join(dir, segment), bytes.subarray(0, 10));
    await b.pull(scope);
    expect(await rows(b)).toEqual([]);
    writeFileSync(join(dir, segment), bytes);
    await b.pull(scope);
    expect(await rows(b)).toHaveLength(10);
  });

  it("rejects mismatched segment identities and impossible causal bases", async () => {
    const folder = temp();
    const b = pc(folder, "b").client;
    const dir = join(folder, "threads-v2", "bot", "thread", "foreign");
    mkdirSync(dir, { recursive: true });
    const head: SyncHead = {
      v: 2, threadId: "thread", writerId: "foreign", generation: 1, sealedThrough: 0, firstSeq: 1, lastSeq: 1, seen: {},
      versions: [{ seq: 1, seen: {}, baseStamp: "5:other", kind: "row", rowId: "m", value: msg("m", "bad"), origin: "foreign" }],
    };
    writeFileSync(join(dir, "head.json"), JSON.stringify(head));
    writeFileSync(join(dir, "seg-2-3.json.gz"), gzipSync(JSON.stringify(head)));
    expect((await b.pull(scope)).rejected).toBe(2);
    expect(await rows(b)).toEqual([]);
  });

  it("deepens a concurrent head when its ancestor arrives after its child", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    const c = pc(folder, "c").client;
    await chain(a, ["p0", "p1", "p2"]);
    await a.flush(scope);
    await chain(b, ["c1", "c2"], "p2");
    await b.commit(scope, [{ kind: "head", value: "c2" }]);
    await b.flush(scope);
    await chain(c, ["q1", "q2", "q3", "q4"]);
    await c.commit(scope, [{ kind: "head", value: "q4" }]);
    const dir = await writerDir(a, folder);
    const hidden = join(temp(), "head.json");
    renameSync(join(dir, "head.json"), hidden);
    await c.pull(scope);
    expect(await topHead(c)).toBe("q4");
    renameSync(hidden, join(dir, "head.json"));
    await c.pull(scope);
    expect(await topHead(c)).toBe("c2");
  });

  it("counts every parent of a row edited concurrently with different parents", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    const c = pc(folder, "c").client;
    await chain(a, ["x"]);
    await chain(a, ["y2", "y"]);
    await put(a, "m", "m", { parentId: "x" });
    await converge(a, b, c);
    await put(a, "m", "ma", { parentId: "x" });
    await put(b, "m", "mb", { parentId: "y" });
    await put(a, "l", "l", { parentId: "m" });
    await a.commit(scope, [{ kind: "head", value: "l" }]);
    await chain(c, ["k1", "k2", "k3", "k4"], null, 5);
    await c.commit(scope, [{ kind: "head", value: "k4" }]);
    const d = pc(folder, "d").client;
    await converge(a, b, c, d);
    expect(await d.variants(scope, "row", "m")).toHaveLength(2);
    expect(await topHead(d)).toBe("l");
  });

  it("recounts a head after an edit closes a parent cycle", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const c = pc(folder, "c").client;
    const d = pc(folder, "d").client;
    await chain(a, ["w", "z1", "z2", "z3"]);
    await a.commit(scope, [{ kind: "head", value: "z3" }]);
    await chain(c, ["k1", "k2", "k3"], null, 5);
    await c.commit(scope, [{ kind: "head", value: "k3" }]);
    await converge(a, c, d);
    expect(await topHead(d)).toBe("z3");
    await put(a, "z1", "z1", { parentId: "z2" });
    await converge(a, d);
    expect(await topHead(d)).toBe("k3");
  });

  it("keeps the original answer when the shared parents form a cycle", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    const question = (subtitle: string): Partial<Message> => ({
      role: "bot", kind: "options", card: { title: "Pick", subtitle, options: ["Yes", "No"], askUser: true },
    });
    await put(a, "first", "First?", { ...question("First?"), parentId: "fork" });
    await put(a, "fork", "Shared", { role: "bot", parentId: "first" });
    await a.commit(scope, [{ kind: "head", value: "fork" }]);
    await converge(a, b);
    await put(a, "next", "Next?", { ...question("Next?"), parentId: "fork", at: 2 });
    await a.commit(scope, [{ kind: "head", value: "next" }]);
    await put(b, "reply", "Yes", { parentId: "fork", at: 3 });
    await b.commit(scope, [{ kind: "head", value: "reply" }]);
    await converge(a, b);
    const merge = await a.merge(scope, "next", ["reply"], "next");
    expect(merge?.rows.map((row) => row.message)).toMatchObject([{ id: "reply", parentId: "next", answersCard: "first" }]);
  });

  it("ranks a missing leaf above a null head", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    const d = pc(folder, "d").client;
    await a.commit(scope, [{ kind: "head", value: null }]);
    await b.commit(scope, [{ kind: "head", value: "ghost" }]);
    await converge(a, b, d);
    expect(await topHead(d)).toBe("ghost");
  });

  it("forgets head depths read inside a rolled back batch", async () => {
    const folder = temp();
    const a = pc(folder, "a").client;
    const b = pc(folder, "b").client;
    const c = pc(folder, "c").client;
    await chain(b, ["lb1", "lb2", "lb3"], null, 5);
    await b.commit(scope, [{ kind: "head", value: "lb3" }]);
    await chain(c, ["d2", "d1"]);
    await chain(c, ["r", "lc"]);
    await c.commit(scope, [{ kind: "head", value: "lc" }]);
    await converge(b, c, a);
    expect(await topHead(a)).toBe("lb3");
    await expect(a.commit(scope, [
      { kind: "row", value: msg("r", "r", { parentId: "d1" }) },
      { kind: "head", value: "lc" },
      { kind: "row", value: msg("", "invalid") },
    ])).rejects.toThrow();
    await put(a, "s", "s");
    expect(await topHead(a)).toBe("lb3");
  });

  it("keeps removed reactions and closed questions on both PCs over 200 days", async () => {
    const folder = temp();
    const a = pc(folder, "a", 262144), b = pc(folder, "b", 262144);
    const higher = (await a.client.state(scope)).writerId > (await b.client.state(scope)).writerId;
    const [first, last] = higher ? [a.client, b.client] : [b.client, a.client];
    const like = { emoji: "👍", by: "user" };
    const wave = { emoji: "👋", by: "user" };
    const save = async (client: ThreadSyncV2, rows: Message[]) => {
      for (let i = 0; i < rows.length; i += 100) await client.commit(scope, rows.slice(i, i + 100).map(value => ({ kind: "row", value })));
    };
    const original = Array.from({ length: 200 }, (_, day) => {
      const at = new Date(2026, 4, day + 1, 9).getTime();
      return day % 2 ? msg(String(day), "Hello", { at, reactions: [like] })
        : msg(String(day), "Ready?", { at, role: "bot", kind: "options", card: { title: "Q", subtitle: "Ready?", askUser: true, options: ["Yes", "No"] } });
    });
    await save(first, original);
    await converge(first, last);
    await save(first, original.map((row, day) => row.card ? { ...row, card: { ...row.card, subtitle: "Ready now?", ...(day % 4 ? { answered: "No" } : {}) } }
      : { ...row, reactions: [like, wave] }));
    await save(last, original.map((row, day) => row.card ? { ...row, card: { ...row.card, ...(day % 4 ? { answered: "Yes" } : { dismissed: true }) } }
      : { ...row, reactions: undefined }));
    await converge(last, first);
    for (const { client, options } of [a, b]) {
      const check = (saved: Message[]) => {
        const stale = saved.filter(row => row.card ? Number(row.id) % 4 ? row.card.answered !== "Yes" : !row.card.dismissed
          : row.reactions?.some(mark => mark.emoji === like.emoji));
        expect.soft(stale.length).toBe(0);
        expect.soft(saved.filter(row => row.reactions?.some(mark => mark.emoji === wave.emoji))).toHaveLength(100);
      };
      check(await rows(client));
      await client.close();
      clients.splice(clients.indexOf(client), 1);
      check(await rows(pc(folder, options.deviceId, 262144, options.dataDir).client));
    }
  });

  it.each(["first", "last"])("keeps corrected lines and answers when an offline reaction sorts %s", async order => {
    const folder = temp();
    const a = pc(folder, "a"), b = pc(folder, "b");
    const higher = (await a.client.state(scope)).writerId > (await b.client.state(scope)).writerId;
    const [peer, sender] = higher === (order === "first") ? [a.client, b.client] : [b.client, a.client];
    const card = (answered: string) => msg("card", "Open it?", {
      role: "bot", kind: "options", card: { title: "Q", subtitle: "Open it?", options: ["Yes", "No"], answered, askUser: true },
    });
    const original = [
      msg("held", "Blue", { queued: true, queueId: "held" }),
      msg("early", "Blue", { steered: true }),
      msg("ask", "Blue", { quick: { state: "asked" } }),
      card("Yes"),
    ];
    const save = (client: ThreadSyncV2, messages: Message[]) => client.commit(scope, messages.map(value => ({ kind: "row", value })));
    await save(sender, original);
    await converge(sender, peer);
    const delivered = ["held", "early", "ask"].map(id => msg(id, "Green", { queueId: id }));
    await save(sender, delivered.map(row => ({ ...row, queued: true })));
    const corrected = [...delivered, card("No")];
    await save(sender, corrected);
    const reactions = [{ emoji: "👍", by: "user" }];
    await save(peer, original.map(row => ({ ...row, reactions })));
    await converge(sender, peer);
    for (const { client, options } of [a, b]) {
      const changes = await client.changes(scope);
      const current = await rows(client);
      expect(await client.variants(scope, "row", "held")).toHaveLength(2);
      await client.close();
      clients.splice(clients.indexOf(client), 1);
      const saved = await rows(pc(folder, options.deviceId, 4096, options.dataDir).client);
      for (const row of corrected) {
        const expected = { ...row, reactions };
        expect(current.find(item => item.id === row.id)).toMatchObject(expected);
        expect(changes.findLast(change => change.rowId === row.id)?.value).toMatchObject(expected);
        expect(saved.find(item => item.id === row.id)).toMatchObject(expected);
      }
      expect(saved.some(row => row.queued)).toBe(false);
    }
  });
});
