import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import * as atomic from "./atomic.ts";
import { createDriveClient } from "./drive-client.ts";
import { createDriveMirror, decodeDrivePath, drivePathHash, drivePathRule, encodeDrivePath, renameDriveFile, DriveMirrorError, type DriveHashes, type DriveOwner } from "./drive-mirror.ts";
import { BOARD_DIR, createBoard } from "./board.ts";
import { DriveIdentityError, readDriveOwnIds, type DriveOwnIds } from "./drive-own-ids.ts";
import { GoogleAccount } from "./google-account.ts";
import { GOOGLE_BINDING_FILE, GOOGLE_MIRROR_DIR, GOOGLE_TABLE_FILE, createGoogleSync, type GoogleSync } from "./google-sync.ts";
import { applySyncOperations, createSyncOperation, emptyProfileSyncState, loadProfileSyncSettings, readSyncOperations, saveProfileSyncSettings, syncOperationFileName, writeSyncOperation } from "./profile-sync.ts";
import { FakeDrive } from "./testing/fake-drive.ts";
import { createThreadRoutes } from "./thread-routes.ts";

const OWNER: DriveOwner = { issuer: "https://accounts.google.com", sub: "account-a" };
interface PC { folder: string; statePath: string; ids: DriveOwnIds; mirror: ReturnType<typeof createDriveMirror> }
let root: string;
let drive: FakeDrive;
let pcs: PC[];

// Fake Drive returns parents only when the request asks for them.
const withParents: typeof fetch = async (input, init) => {
  const responsePromise = drive.fetch(input, init);
  const raw = input instanceof URL ? input.href : input instanceof Request ? input.url : input;
  const url = new URL(raw);
  if (url.searchParams.get("alt") === "media" || !url.searchParams.get("fields")?.endsWith(",parents")) return responsePromise;
  return responsePromise.then(async (response) => {
    if (!response.ok) return response;
    const parents = drive.records.get(decodeURIComponent(url.pathname.split("/").at(-1) ?? ""))?.parents;
    const parsed = z.object({}).passthrough().parse(await response.json());
    return Response.json(parents ? { ...parsed, parents } : parsed);
  });
};

function mirrorFor(pc: Omit<PC, "mirror">, options: Partial<Parameters<typeof createDriveMirror>[0]> = {}) {
  return createDriveMirror({ owner: OWNER, mirrorPath: pc.folder, statePath: pc.statePath, ownIds: pc.ids,
    client: createDriveClient({ getAccessToken: async () => "test-access", fetch: withParents }), now: () => 100, ...options });
}

function write(pc: PC, path: string, bytes: string | Buffer): void {
  const target = join(pc.folder, ...path.split("/"));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes);
}

const read = (pc: PC, path: string) => readFileSync(join(pc.folder, ...path.split("/")), "utf8");
const seed = (path: string, text: string | Buffer) => drive.add(encodeDrivePath(path), { ph: drivePathHash(path) }, Buffer.from(text), [drive.root().id]);
const table = (pc: PC) => z.object({
  version: z.literal(1), binding: z.object({ owner: z.object({ issuer: z.string(), sub: z.string() }), rootId: z.string().nullable(), mirrorPath: z.string(), generation: z.number() }),
  files: z.record(z.string(), z.object({ driveId: z.string(), md5: z.string(), size: z.string() })), syncedAt: z.number(),
}).parse(JSON.parse(readFileSync(pc.statePath, "utf8")));

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "orbit-drive-mirror-")));
  drive = new FakeDrive();
  pcs = ["home", "work", "laptop"].map((name, index) => {
    const folder = join(root, name, "mirror");
    mkdirSync(folder, { recursive: true });
    const ids = { profileDeviceId: `device-${name}`, writerId: `writer-${name}`, memoryDeviceId: ["a", "b", "c"][index].repeat(12) };
    const pc = { folder, statePath: join(root, name, "table.json"), ids };
    return { ...pc, mirror: mirrorFor(pc) };
  });
});

afterEach(() => {
  for (const pc of pcs) expect(statSync(pc.folder).isDirectory()).toBe(true);
  rmSync(root, { recursive: true, force: true });
});

describe("Drive mirror", () => {
  it.each(["pictures/한글 100%.png", "assets/a+b.jpg", "threads-v2 (1)/bot/thread/writer/seg-1-2.json.gz"])("round-trips %s in a flat name and short hash", (path) => {
    expect(decodeDrivePath(encodeDrivePath(path))).toBe(path);
    expect(encodeDrivePath(path)).not.toContain("/");
    expect(drivePathHash(path)).toHaveLength(32);
    expect(drivePathHash(path)).toBe(createHash("sha256").update(path).digest("hex").slice(0, 32));
  });

  it.each(["../outside", "/absolute", "pictures\\outside", "pictures//x", "pictures/NUL.png", "pictures/a.", "pictures/a:stream", "%oops", "pictures%2fwrong.png"])("rejects an unsafe or noncanonical name %s", (name) => {
    expect(decodeDrivePath(name)).toBeNull();
  });

  it.each([
    ["devices/device-home.json", "own"], ["devices/device-work.json", "peer"],
    ["changes/000000000001-device-home-op.json", "own"], ["changes/000000000001-device-work-op.json", "once"],
    ["changes/000000000001-device-home-op.notes", "own"], ["changes/000000000001-device-work-op.notes", "once"],
    ["changes/000000000001-device-home-op.paths", "own"], ["changes/000000000001-device-work-op.paths", "once"],
    ["changes/000000000001-device-home-op.pin", "own"], ["changes/000000000001-device-work-op.pin", "once"],
    ["changes/000000000001-device-home-op.style", "own"], ["changes/000000000001-device-work-op.style", "once"],
    ["memory-v2/bot/aaaaaaaaaaaa.json", "own"], ["memory-v2 (1)/bot/aaaaaaaaaaaa.json", "own"], ["memory-v2 (2)/bot/bbbbbbbbbbbb.json", "peer"],
    ["threads-v2/bot/thread/writer-home/head.json", "own"], ["threads-v2 (1)/bot/thread/writer-home/head.json", "own"], ["threads-v2 (2)/bot/thread/writer-work/head.json", "peer"],
    ["threads-v2/bot/thread/writer-home/seg-1-2.json.gz", "once"], ["threads-v2/bot/thread/writer-home/from-writer-gone-3-4.json.gz", "once"], ["threads-v2/bot/thread/writer-home/from-writer-gone-4.json.gz", "unknown"], ["assets/a.png", "once"], ["pictures/a.png", "once"], ["workspace.json", "once"],
    ["threads/bot/thread.conflict-work-1.json", "once"], ["threads/bot/thread.deleted.json", "once"], ["memory/bot/.ancestry/MEMORY.md.json", "once"],
    ["board/device-home/p0123456789abcdef01234567.json", "own"], ["board/device-work/p0123456789abcdef01234567.json", "peer"],
    ["board/device-home/deleted.json", "own"], ["board/device-work/deleted.json", "peer"],
    ["board/device-work/notes.json", "unknown"], ["board/p0123456789abcdef01234567.json", "unknown"],
    ["devices/device-home.json.1.tmp", "ignore"], ["notes.txt", "unknown"], ["memory-v2 (0)/bot/aaaaaaaaaaaa.json", "unknown"],
  ])("classifies %s as %s", (path, rule) => {
    expect(drivePathRule(path, pcs[0].ids)).toBe(rule);
  });

  it.each([{ memoryNotes: false }, { mascotStyle: "icon-36" }])("mirrors isolated bot ops across three PCs: %j", async (changes) => {
    const record = createSyncOperation({
      operationId: "notes", deviceId: pcs[0].ids.profileDeviceId, sequence: 1, recordedAt: 100,
      entity: "bot", entityId: "tutor", changes,
    });
    writeSyncOperation(pcs[0].folder, record);
    const path = `changes/${syncOperationFileName(record)}`;
    expect(path).toMatch(changes.mascotStyle ? /\.style$/ : /\.notes$/);
    expect((await pcs[0].mirror.syncOnce()).uploaded).toEqual([path]);
    for (const pc of pcs.slice(1)) {
      expect((await pc.mirror.syncOnce()).downloaded).toEqual([path]);
      const read = readSyncOperations(pc.folder);
      expect(read.invalidFiles).toEqual([]);
      expect(read.operations).toEqual([record]);
      expect(applySyncOperations(emptyProfileSyncState(), read.operations).bots.tutor).toMatchObject(changes);
    }
  });

  it("carries Board posts and their fixes to the other PC", async () => {
    const [home, work] = pcs.map((pc) => ({ pc, board: createBoard({ dir: join(pc.folder, "..", BOARD_DIR), pcId: () => pc.ids.profileDeviceId }) }));
    const same = { out: (id: string) => id, in: (id: string) => id };
    const stuck = home!.board.post({ author_bot_id: "astra", kind: "stuck", title: "Codex usage limit", body: "Codex usage limit", source_ref: "call:ta:0:engine:limit" });
    home!.board.sync(home!.pc.folder, same);
    const path = `board/${home!.pc.ids.profileDeviceId}/${stuck.id}.json`;
    expect((await home!.pc.mirror.syncOnce()).uploaded).toEqual([path]);
    expect((await work!.pc.mirror.syncOnce()).downloaded).toEqual([path]);
    expect(work!.board.sync(work!.pc.folder, same).pulled).toBe(1);
    expect(work!.board.get(stuck.id)).toMatchObject({ status: "open" });

    home!.board.solve(stuck.id, "Use Claude.");
    home!.board.sync(home!.pc.folder, same);
    expect((await home!.pc.mirror.syncOnce()).uploaded).toEqual([path]);
    expect((await work!.pc.mirror.syncOnce()).downloaded).toEqual([path]);
    work!.board.sync(work!.pc.folder, same);
    expect(work!.board.get(stuck.id)).toMatchObject({ status: "solved", fix: "Use Claude." });
  });

  it("keeps each PC's own files authoritative across three PCs", async () => {
    const paths = pcs.map((pc) => [`devices/${pc.ids.profileDeviceId}.json`, `memory-v2/bot/${pc.ids.memoryDeviceId}.json`, `threads-v2/bot/thread/${pc.ids.writerId}/head.json`, `changes/000000000001-${pc.ids.profileDeviceId}-op.json`]);
    for (const [index, pc] of pcs.entries()) {
      for (const path of paths[index]) write(pc, path, `local-${index}`);
      expect((await pc.mirror.syncOnce()).uploaded).toHaveLength(4);
    }
    for (const [index, pc] of pcs.entries()) {
      await pc.mirror.syncOnce();
      for (const path of paths[index]) expect(read(pc, path)).toBe(`local-${index}`);
      for (const [peer, peerPaths] of paths.entries()) for (const path of peerPaths) expect(read(pc, path)).toBe(`local-${peer}`);
    }
    const file = [...drive.records.values()].find(({ file }) => decodeDrivePath(file.name) === paths[0][2])!;
    drive.edit(file.file.id, Buffer.from("late peer copy"));
    const summary = await pcs[0].mirror.syncOnce();
    expect(summary.uploaded).toEqual([paths[0][2]]);
    expect(summary.downloaded).not.toContain(paths[0][2]);
    expect(read(pcs[0], paths[0][2])).toBe("local-0");
    expect(drive.records.get(file.file.id)!.bytes.toString()).toBe("local-0");
  });

  it.each(["local", "remote"])("replaces a %s picture fragment only with the bytes named by the asset", async (broken) => {
    const picture = "a complete photo";
    const path = `assets/${createHash("sha256").update(picture).digest("hex")}.png`;
    const remote = seed(path, broken === "remote" ? "piece" : picture);
    write(pcs[0], path, broken === "local" ? "piece" : picture);
    await pcs[0].mirror.syncOnce();
    expect(read(pcs[0], path)).toBe(picture);
    expect(drive.records.get(remote.id)!.bytes.toString()).toBe(picture);
    await pcs[1].mirror.syncOnce();
    expect(read(pcs[1], path)).toBe(picture);
  });

  it.each([true, false])("uses the complete copy when the first picture is broken (fragment here %s)", async (here) => {
    const picture = "a complete photo";
    const path = `assets/${createHash("sha256").update(picture).digest("hex")}.png`;
    seed(path, "piece");
    seed(path, picture);
    if (here) write(pcs[0], path, "piece");
    await pcs[0].mirror.syncOnce();
    expect(read(pcs[0], path)).toBe(picture);
  });

  it("does not pass on a broken picture in either direction", async () => {
    const path = `assets/${"a".repeat(64)}.png`;
    write(pcs[0], path, "piece");
    expect((await pcs[0].mirror.syncOnce()).uploaded).toEqual([]);
    seed(path, "another piece");
    expect((await pcs[1].mirror.syncOnce()).downloaded).toEqual([]);
  });

  it.each(["assets/a.png", "pictures/a.png", "workspace.json", "threads-v2/bot/thread/writer-home/seg-1-2.json.gz", "threads/bot/thread.json", "memory/bot/MEMORY.md", "changes/000000000001-device-work-op.json"])("never overwrites either differing copy of %s", async (path) => {
    const remote = seed(path, "remote");
    write(pcs[0], path, "local");
    const before = drive.records.get(remote.id)!.file.modifiedTime;
    const summary = await pcs[0].mirror.syncOnce();
    expect(summary.conflicts).toEqual([path]);
    expect(summary.uploaded).toEqual([]);
    expect(summary.downloaded).toEqual([]);
    expect(read(pcs[0], path)).toBe("local");
    expect(drive.records.get(remote.id)!.bytes.toString()).toBe("remote");
    expect(drive.records.get(remote.id)!.file.modifiedTime).toBe(before);
    expect(table(pcs[0]).files[path]).toBeUndefined();
    for (const pc of pcs.slice(1)) {
      await pc.mirror.syncOnce();
      if (drivePathRule(path, pc.ids) === "own") expect(existsSync(join(pc.folder, path))).toBe(false);
      else expect(read(pc, path)).toBe("remote");
    }
  });

  it("publishes peer files atomically after the entire download", async () => {
    const path = "threads-v2/bot/thread/writer-home/head.json";
    const body = "x".repeat(200_000);
    seed(path, body);
    write(pcs[1], path, "old");
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    drive.onDownload = async () => { entered(); await gate; };
    const pass = pcs[1].mirror.syncOnce();
    await started;
    expect(read(pcs[1], path)).toBe("old");
    release();
    expect((await pass).downloaded).toEqual([path]);
    expect(read(pcs[1], path)).toBe(body);
    expect(readdirSync(dirname(join(pcs[1].folder, path)))).toEqual(["head.json"]);
    drive.onDownload = undefined;
    await pcs[2].mirror.syncOnce();
    expect(read(pcs[2], path)).toBe(body);
  });

  it("uploads every pre-existing kind in dependency order on its first pass", async () => {
    const paths = ["devices/device-home.json", "workspace.json", "assets/a.png", "pictures/a.png", "threads-v2/bot/thread/writer-home/seg-1-2.json.gz", "changes/000000000001-device-home-op.json", "memory/bot/MEMORY.md", "threads/bot/thread.json", "memory-v2/bot/aaaaaaaaaaaa.json", "threads-v2/bot/thread/writer-home/head.json"];
    for (const path of paths.toReversed()) write(pcs[0], path, path);
    write(pcs[0], "devices/device-home.json.1.tmp", "partial");
    const summary = await pcs[0].mirror.syncOnce();
    expect(summary.uploaded).toEqual(paths);
    expect(drive.uploads.map((upload) => decodeDrivePath(upload.name))).toEqual(paths);
    expect(summary.skipped).toContain("devices/device-home.json.1.tmp");
    expect(Object.keys(table(pcs[0]).files)).toEqual(paths);
    expect(table(pcs[0]).binding).toEqual({ owner: OWNER, rootId: drive.root().id, mirrorPath: pcs[0].folder, generation: 1 });
    expect(table(pcs[0]).syncedAt).toBe(100);
  });

  it("downloads write-once files before memory, heads and devices", async () => {
    const paths = ["workspace.json", "assets/a.png", "pictures/a.png", "threads-v2/bot/thread/writer-home/seg-1-2.json.gz", "changes/000000000001-device-home-op.json", "memory-v2/bot/aaaaaaaaaaaa.json", "threads-v2/bot/thread/writer-home/head.json", "devices/device-home.json"];
    for (const path of paths.toReversed()) seed(path, path);
    expect((await pcs[1].mirror.syncOnce()).downloaded).toEqual(paths);
    expect(drive.downloads.map((id) => decodeDrivePath(drive.records.get(id)!.file.name))).toEqual(paths);
  });

  it("lands chats one by one on a chat-first pass, open chat then the most recent, each head after its own segments", async () => {
    const dir = (chat: number) => `threads-v2/bot/chat-${chat}/writer-home`;
    const segments = (chat: number) => [1, 2, 3].map((seg) => `${dir(chat)}/seg-${seg}-${seg}.json.gz`);
    for (let chat = 0; chat < 10; chat++) {
      for (const path of segments(chat)) seed(path, path);
      seed(`${dir(chat)}/head.json`, `head ${chat}`);
    }
    const heads: number[] = [];
    const readyAtHead: boolean[] = [];
    drive.onDownload = async (file) => {
      const path = decodeDrivePath(file.name)!;
      const chat = Number(/chat-(\d+)/.exec(path)![1]);
      if (path.endsWith("/head.json")) {
        heads.push(chat);
        readyAtHead.push(segments(chat).every((segment) => existsSync(join(pcs[1].folder, segment))));
      } else await delay(5);
    };
    const summary = await mirrorFor(pcs[1], { chatFirst: true, openThread: "chat-3" }).syncOnce();
    expect(summary.downloaded).toHaveLength(40);
    expect(heads).toEqual([3, 9, 8, 7, 6, 5, 4, 2, 1, 0]);
    expect(readyAtHead).toEqual(Array(10).fill(true));
    const paths = drive.downloads.map((id) => decodeDrivePath(drive.records.get(id)!.file.name)!);
    expect(paths.indexOf(`${dir(9)}/head.json`)).toBeLessThan(paths.indexOf(segments(0)[0]));
  });

  it("finishes the other chats after the open chat's last file is its head", async () => {
    const paths = [
      "threads-v2/bot/open/writer-home/seg-1-1.json.gz",
      "threads-v2/bot/open/writer-home/head.json",
      ...Array.from({ length: 5 }, (_, i) => `threads-v2/bot/chat-${i}/writer-home/head.json`),
    ];
    for (const path of paths) seed(path, path);
    const result = await mirrorFor(pcs[1], { chatFirst: true, openThread: "open", preferred: () => undefined }).syncOnce();
    expect(result.downloaded).toHaveLength(paths.length);
    expect(new Set(result.downloaded)).toEqual(new Set(paths));
  });

  it("takes the requested chat next even after the first downloads have started", async () => {
    for (let i = 0; i < 30; i++) seed(`threads-v2/bot/chat-${i}/writer-home/head.json`, "head");
    const down: string[] = [];
    let wanted: string | undefined;
    drive.onDownload = (file) => {
      down.push(decodeDrivePath(file.name)!.split("/")[2]!);
      wanted = "chat-0";
    };
    await mirrorFor(pcs[1], { chatFirst: true, preferred: () => wanted ? { threadId: wanted } : undefined }).syncOnce();
    expect(down[0]).toBe("chat-29");
    expect(down.indexOf("chat-0")).toBeLessThan(10);
    expect(new Set(down).size).toBe(30);
  });

  it("keeps a lost head in the catch-up until its local copy is back", async () => {
    const head = "threads-v2/bot/thread/writer-home/head.json";
    seed(head, "head");
    const here = pcs[1];
    await here.mirror.syncOnce();
    rmSync(join(here.folder, head));
    const missing: boolean[] = [];
    await mirrorFor(here, { chatFirst: true, behind: paths => missing.push(paths.has(head)) }).syncOnce();
    expect(missing[0]).toBe(true);
    expect(missing.at(-1)).toBe(false);
    expect(readFileSync(join(here.folder, head), "utf8")).toBe("head");
  });

  it("changes course while the previously open chat still has files to fetch", async () => {
    for (let i = 1; i <= 30; i++) seed(`threads-v2/bot/old/writer-home/seg-${i}-${i}.json.gz`, "part");
    seed("threads-v2/bot/new/writer-home/head.json", "head");
    const down: string[] = [];
    drive.onDownload = file => { down.push(decodeDrivePath(file.name)!.split("/")[2]!); };
    await mirrorFor(pcs[1], {
      chatFirst: true, openThread: "old", preferred: () => down.length ? { threadId: "new" } : undefined,
    }).syncOnce();
    expect(down[0]).toBe("old");
    expect(down.indexOf("new")).toBeLessThan(10);
    expect(down).toHaveLength(31);
  });

  it("sends this PC's presence before a chat-first catch-up and takes peer presence after it", async () => {
    for (let chat = 0; chat < 5; chat++) seed(`threads-v2/bot/chat-${chat}/writer-home/seg-1-1.json.gz`, `chat ${chat}`);
    seed("devices/device-home.json", "home");
    write(pcs[1], "devices/device-work.json", "work");
    const sentBefore: boolean[] = [];
    drive.onDownload = async (file) => {
      if (decodeDrivePath(file.name)!.startsWith("threads-v2/")) sentBefore.push(drive.uploads.some((upload) => decodeDrivePath(upload.name) === "devices/device-work.json"));
    };
    await mirrorFor(pcs[1], { chatFirst: true }).syncOnce();
    expect(sentBefore).toEqual(Array(5).fill(true));
    expect(decodeDrivePath(drive.records.get(drive.downloads.at(-1)!)!.file.name)).toBe("devices/device-home.json");
  });

  it("lands workspace and chats before a throttled peer presence stops the pass", async () => {
    const peer = seed("devices/device-home.json", "home");
    const landed = ["workspace.json", "threads-v2/bot/thread/writer-home/seg-1-1.json.gz"];
    for (const path of landed) seed(path, path);
    const client = createDriveClient({ getAccessToken: async () => "test-access", fetch: async (input, init) => {
      const url = new URL(input instanceof URL ? input.href : input instanceof Request ? input.url : input);
      return url.pathname.endsWith(`/${peer.id}`) && url.searchParams.get("alt") === "media" ? new Response(null, { status: 429, headers: { "retry-after": "3" } }) : withParents(input, init);
    } });
    const summary = await mirrorFor(pcs[1], { client }).syncOnce();
    expect(summary.retryAfterMs).toBe(3_000);
    expect(summary.downloaded).toEqual(landed);
    expect(Object.keys(table(pcs[1]).files)).toEqual(landed);
    expect(existsSync(join(pcs[1].folder, "devices/device-home.json"))).toBe(false);
  });

  it("ranks each path once per pass whatever order Drive lists them in", async () => {
    const kinds = (index: number) => [`pictures/p${index}.png`, `changes/${String(index + 1).padStart(12, "0")}-device-work-op.json`, `threads-v2/bot/t${index}/writer-work/seg-1-1.json.gz`, `threads-v2/bot/t${index}/writer-work/head.json`];
    const paths = Array.from({ length: 30 }, (_, index) => kinds(index)).flat();
    for (const [index] of paths.entries()) seed(paths[(index * 37) % paths.length], "x");
    const endsWith = vi.spyOn(String.prototype, "endsWith");
    await pcs[1].mirror.syncOnce();
    const ruleCalls = endsWith.mock.calls.filter(([suffix]) => suffix === ".tmp").length;
    endsWith.mockRestore();
    // drivePathRule checks .tmp first, so this counts its calls.
    expect(ruleCalls).toBeLessThan(paths.length * 10);
  });

  describe("boot and wake catch-up", () => {
    let sync: GoogleSync | undefined;
    const open = "threads-v2/bot/z-open/writer-home";
    const other = "threads-v2 (1)/aaa/a-other/writer-home";
    const chatStore = { botByThread: () => ({}), groupByThread: () => null, loaded: () => true, messagesFor: () => [{ id: "m1" }], oldFileWaits: () => false };
    const downloaded = () => drive.downloads.map((id) => decodeDrivePath(drive.records.get(id)!.file.name)!);

    async function boot(clock: { now: number }, opened: () => string | null, pull: (threadId: string) => void, pc = pcs[1]) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const dataDir = dirname(pc.statePath);
      pc.folder = join(dataDir, GOOGLE_MIRROR_DIR);
      pc.statePath = join(dataDir, GOOGLE_TABLE_FILE);
      mkdirSync(pc.folder);
      await mirrorFor(pc).syncOnce();
      writeFileSync(join(dataDir, GOOGLE_BINDING_FILE), JSON.stringify({
        version: 1, spaceId: "test-space", owner: OWNER, emailHint: "test@example.com", transport: "google-drive",
        rootId: drive.root().id, mirrorPath: pc.folder, transportStatePath: pc.statePath, workspaceId: "test-workspace", heldBots: [], phase: "ready",
      }));
      const account = new GoogleAccount({ id: "test-client", secret: "test-secret" }, null, {
        fetch: async () => Response.json({ access_token: "test-access", expires_in: 3600 }), log: () => {},
      });
      account.setSession({ refreshToken: "test-refresh", sub: OWNER.sub, email: "test@example.com" });
      sync = createGoogleSync({
        dataDir, account, folder: () => pc.folder, prepare: () => {}, unusedBots: () => [], activate: () => "test-workspace",
        ownIds: () => pc.ids, fetch: withParents, now: () => clock.now, openThread: opened, pull, log: () => {},
      });
      return sync;
    }

    function backlog(prefix: string) {
      drive.pageSize = 1000;
      for (let i = 0; i < 40; i++) seed(`pictures/${prefix}-${i}.png`, "picture");
      seed(`${other}/seg-1-2.json.gz`, "other rows");
      seed(`${other}/head.json`, "other head");
      const segments = Array.from({ length: 10 }, (_, i) => `${open}/seg-${i * 2 + 1}-${i * 2 + 2}.json.gz`);
      for (const path of segments) seed(path, "open rows");
      const head = seed(`${open}/head.json`, "open head");
      seed("memory-v2/bot/aaaaaaaaaaaa.json", "memory");
      seed("devices/device-home.json", "device");
      return { head, segments };
    }

    afterEach(() => {
      sync?.stop();
      sync = undefined;
      vi.useRealTimers();
    });

    it("lands chat heads before 40 pictures on boot with no open thread", async () => {
      const google = await boot({ now: 1_800_000_000_000 }, () => null, () => {});
      const { segments } = backlog("no-open");
      const readyAtHead: boolean[] = [];
      drive.onDownload = async (file) => {
        if (decodeDrivePath(file.name)!.endsWith("/head.json")) {
          readyAtHead.push((decodeDrivePath(file.name)!.startsWith(open) ? segments : [`${other}/seg-1-2.json.gz`]).every((path) => existsSync(join(pcs[1].folder, path))));
        }
      };
      google.resume();
      await google.kick();
      const paths = downloaded();
      const picture = paths.findIndex((path) => path.startsWith("pictures/"));
      expect(paths.indexOf(`${open}/head.json`)).toBeLessThan(picture);
      expect(paths.indexOf(`${other}/head.json`)).toBeLessThan(picture);
      expect(readyAtHead).toEqual([true, true]);
    });

    it("lands the open chat before 40 pictures on boot and keeps normal passes picture-first", async () => {
      const pulls: string[] = [];
      const google = await boot({ now: 1_800_000_000_000 }, () => "z-open", (threadId) => { pulls.push(threadId); });
      const { head, segments } = backlog("boot");
      const readyAtHead: boolean[] = [];
      const pulledAtPicture: boolean[] = [];
      let active = 0;
      let peak = 0;
      drive.onDownload = async (file) => {
        peak = Math.max(peak, ++active);
        const path = decodeDrivePath(file.name)!;
        if (path === `${open}/head.json`) readyAtHead.push(segments.every((segment) => existsSync(join(pcs[1].folder, segment))));
        if (path.startsWith("pictures/")) pulledAtPicture.push(pulls.includes("z-open"));
        await delay(path.includes("/seg-") ? 2 : 0);
        active--;
      };
      google.resume();
      await google.kick();
      const paths = downloaded();
      expect(paths.indexOf(`${open}/head.json`)).toBeLessThan(paths.findIndex((path) => path.startsWith("pictures/")));
      expect(paths.slice(0, segments.length)).toEqual(segments.toSorted());
      expect(paths.indexOf(`${open}/head.json`)).toBeLessThan(paths.indexOf(`${other}/seg-1-2.json.gz`));
      expect(paths.indexOf(`${other}/head.json`)).toBeLessThan(paths.findIndex((path) => path.startsWith("pictures/")));
      expect(readyAtHead).toEqual([true]);
      expect(pulledAtPicture).toEqual(Array(40).fill(true));
      expect(pulls.filter((threadId) => threadId === "z-open")).toHaveLength(1);
      expect(peak).toBe(8);

      drive.downloads.length = 0;
      drive.onDownload = undefined;
      seed("pictures/normal.png", "new picture");
      seed(`${open}/seg-21-22.json.gz`, "new rows");
      drive.edit(head.id, Buffer.from("new head"));
      await google.kick();
      expect(downloaded()).toEqual(["pictures/normal.png", `${open}/seg-21-22.json.gz`, `${open}/head.json`]);

      google.stop();
      const unopened = await boot({ now: 1_800_000_000_000 }, () => null, () => {}, pcs[2]);
      drive.downloads.length = 0;
      seed("pictures/unopened.png", "new picture");
      drive.edit(head.id, Buffer.from("unopened head"));
      unopened.resume();
      await unopened.kick();
      expect(downloaded()).toEqual([`${open}/head.json`, "pictures/unopened.png"]);
    });

    it("uses chat-first only when a scheduled tick is over 60 seconds late", async () => {
      const clock = { now: 1_800_000_000_000 };
      const google = await boot(clock, () => "z-open", () => {});
      google.resume();
      await google.kick();
      // The kick landed mid-pass, so its one queued pass runs on time before the clock jumps.
      await vi.advanceTimersByTimeAsync(0);
      await google.idle();
      const { head } = backlog("boundary");
      clock.now += 30_000 + 60_000;
      await vi.advanceTimersByTimeAsync(30_000);
      await google.kick();
      expect(downloaded()[0]).toMatch(/^pictures\//);

      drive.downloads.length = 0;
      seed("pictures/wake.png", "new picture");
      seed(`${open}/seg-21-22.json.gz`, "wake rows");
      drive.edit(head.id, Buffer.from("wake head"));
      clock.now += 30_000 + 60_001;
      await vi.advanceTimersByTimeAsync(30_000);
      await google.kick();
      expect(downloaded()).toEqual([`${open}/seg-21-22.json.gz`, `${open}/head.json`, "pictures/wake.png"]);
    });

    it("switches chats without a synchronous save or a wait", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const route = createThreadRoutes({
        store: chatStore, threadSyncGate: { enabled: false },
        dataDir: dirname(pcs[1].statePath), pullSyncedThread: () => {},
        pageSize: () => undefined, DEFAULT_PAGE: 100, messagePage: () => ({ messages: [] }),
      } as unknown as Parameters<typeof createThreadRoutes>[0]);
      const res = { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse;
      const save = vi.spyOn(atomic, "writeFileAtomic");
      try {
        const listed = route.listMessages(res, ["", "z-open"] as RegExpMatchArray, new URL("http://localhost/messages"));
        expect(res.end).toHaveBeenCalledOnce();
        expect(route.openThread()).toBe("z-open");
        expect(save).not.toHaveBeenCalled();
        await listed;
      } finally {
        vi.clearAllTimers();
        save.mockRestore();
      }
    });

    it("puts the remembered open chat first on a cold boot before any renderer list", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const dataDir = dirname(pcs[1].statePath);
      const profile = join(dataDir, "profile-sync.json");
      saveProfileSyncSettings(dataDir, loadProfileSyncSettings(dataDir));
      const settings = readFileSync(profile, "utf8");
      const routes = () => createThreadRoutes({
        store: chatStore, threadSyncGate: { enabled: false },
        dataDir, pullSyncedThread: () => {},
        pageSize: () => undefined, DEFAULT_PAGE: 100, messagePage: () => ({ messages: [] }),
      } as unknown as Parameters<typeof createThreadRoutes>[0]);
      const res = { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse;
      const list = (route: ReturnType<typeof routes>, threadId: string) => route.listMessages(res, ["", threadId] as RegExpMatchArray, new URL("http://localhost/messages"));
      const warm = routes();
      await list(warm, "a-other");
      await vi.advanceTimersByTimeAsync(750);
      await list(warm, "z-open");
      await vi.advanceTimersByTimeAsync(999);
      expect(existsSync(join(dataDir, "open-thread.json"))).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(routes().openThread()).toBe("z-open"));
      expect(JSON.parse(readFileSync(join(dataDir, "open-thread.json"), "utf8"))).toEqual({ threadId: "z-open" });
      const cold = routes();
      const google = await boot({ now: 1_800_000_000_000 }, cold.openThread, () => {});
      const { segments } = backlog("remembered");
      google.resume();
      await google.kick();
      const paths = downloaded();
      expect(paths.slice(0, segments.length)).toEqual(segments.toSorted());
      expect(paths.indexOf(`${open}/head.json`)).toBeLessThan(paths.indexOf(`${other}/seg-1-2.json.gz`));
      const picture = paths.findIndex((path) => path.startsWith("pictures/"));
      expect(paths.filter((path) => path.startsWith("threads-v2")).every((path) => paths.indexOf(path) < picture)).toBe(true);
      expect(cold.openThread()).toBe("z-open");
      rmSync(join(dataDir, "open-thread.json"));
      await list(cold, "z-open");
      expect(existsSync(join(dataDir, "open-thread.json"))).toBe(false);
      await list(cold, "a-other");
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(routes().openThread()).toBe("a-other"));
      expect(readFileSync(profile, "utf8")).toBe(settings);
      expect(paths).not.toContain("profile-sync.json");
      expect(paths).not.toContain("open-thread.json");
    });

    it("boots with no remembered chat from a missing or corrupt open-chat file", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const dataDir = dirname(pcs[1].statePath);
      const routes = () => createThreadRoutes({
        store: chatStore, threadSyncGate: { enabled: false },
        dataDir, pullSyncedThread: () => {},
        pageSize: () => undefined, DEFAULT_PAGE: 100, messagePage: () => ({ messages: [] }),
      } as unknown as Parameters<typeof createThreadRoutes>[0]);
      expect(routes().openThread()).toBeNull();
      for (const text of ["{", "null", "{\"threadId\":7}", ""]) {
        writeFileSync(join(dataDir, "open-thread.json"), text);
        expect(routes().openThread()).toBeNull();
      }
      const res = { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse;
      await routes().listMessages(res, ["", "z-open"] as RegExpMatchArray, new URL("http://localhost/messages"));
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(routes().openThread()).toBe("z-open"));
    });

    it("ends chat-first after the chat tiers finish despite a non-chat failure", async () => {
      const google = await boot({ now: 1_800_000_000_000 }, () => "z-open", () => {});
      const { head } = backlog("non-chat-failure");
      const stuck = seed("pictures/stuck.png", "unavailable");
      drive.onDownload = (file) => { if (file.id === stuck.id) throw new Error("simulated transport failure"); };
      google.resume();
      await google.kick();
      expect(downloaded().indexOf(`${other}/head.json`)).toBeLessThan(downloaded().indexOf("pictures/stuck.png"));
      drive.downloads.length = 0;
      seed("pictures/normal.png", "new picture");
      seed(`${open}/seg-21-22.json.gz`, "new rows");
      drive.edit(head.id, Buffer.from("new head"));
      await google.kick();
      const paths = downloaded();
      expect(paths.indexOf("pictures/normal.png")).toBeLessThan(paths.indexOf(`${open}/seg-21-22.json.gz`));
      expect(paths.indexOf(`${open}/seg-21-22.json.gz`)).toBeLessThan(paths.indexOf(`${open}/head.json`));
      expect(paths).toContain("pictures/stuck.png");
    });
  });

  it("seeds pre-existing peer files too when Drive lacks them", async () => {
    const path = "threads-v2 (1)/bot/thread/writer-work/head.json";
    write(pcs[0], path, "preserved peer history");
    expect((await pcs[0].mirror.syncOnce()).uploaded).toEqual([path]);
    await pcs[2].mirror.syncOnce();
    expect(read(pcs[2], path)).toBe("preserved peer history");
  });

  it("skips unchanged content without another upload or download", async () => {
    write(pcs[0], "devices/device-home.json", "own");
    seed("devices/device-work.json", "peer");
    seed("assets/a.png", "asset");
    await pcs[0].mirror.syncOnce();
    drive.uploads.length = 0;
    drive.downloads.length = 0;
    const state = readFileSync(pcs[0].statePath, "utf8");
    const summary = await pcs[0].mirror.syncOnce();
    expect(summary.uploaded).toEqual([]);
    expect(summary.downloaded).toEqual([]);
    expect(summary.skipped).toHaveLength(3);
    expect(drive.uploads).toEqual([]);
    expect(drive.downloads).toEqual([]);
    expect(readFileSync(pcs[0].statePath, "utf8")).toBe(state);
  });

  it("never downloads an absent own mutable file", async () => {
    const path = "devices/device-home.json";
    seed(path, "stale own copy");
    const summary = await pcs[0].mirror.syncOnce();
    expect(summary.skipped).toEqual([path]);
    expect(existsSync(join(pcs[0].folder, path))).toBe(false);
    expect(drive.downloads).toEqual([]);
  });

  it.runIf(process.platform === "win32").each([
    ["devices/device-home.json", "devices/DEVICE-HOME.json"],
    ["threads-v2/bot/thread/writer-home/head.json", "threads-v2/bot/thread/WRITER-HOME/head.json"],
  ])("rejects a Windows case alias of %s before any transfer", async (own, alias) => {
    write(pcs[0], own, "local owner");
    seed(alias, "remote peer");
    seed("pictures/earlier.png", "earlier transfer");
    await expect(pcs[0].mirror.syncOnce()).rejects.toMatchObject({ problem: "path-alias" });
    expect(read(pcs[0], own)).toBe("local owner");
    expect(drive.uploads).toEqual([]);
    expect(drive.downloads).toEqual([]);
    expect(table(pcs[0]).files).toEqual({});
  });

  it.runIf(process.platform === "win32")("rejects an 8.3 writer alias before any transfer", async () => {
    const writer = "7d3e5b1a-2c4f-4a6b-9e8d-0f1a2b3c4d5e";
    pcs[0].ids.writerId = writer;
    const own = `threads-v2/bot/thread/${writer}/head.json`;
    write(pcs[0], own, "local own head");
    const listing = execFileSync("cmd.exe", ["/d", "/c", "dir", "/x"], { cwd: dirname(dirname(join(pcs[0].folder, own))), encoding: "utf8", windowsHide: true });
    const row = listing.split(/\r?\n/).find((line) => line.trim().endsWith(writer));
    const short = row?.match(/\S*~\d+\S*/)?.[0] ?? "7D3E5B~1";
    seed(`threads-v2/bot/thread/${short}/head.json`, "remote peer head");
    await expect(mirrorFor(pcs[0]).syncOnce()).rejects.toMatchObject({ problem: "path-alias" });
    expect(read(pcs[0], own)).toBe("local own head");
    expect(drive.uploads).toEqual([]);
    expect(drive.downloads).toEqual([]);
  });

  it.runIf(process.platform === "win32").each([
    "devices/DEVICE-HOME.json", "threads-v2/bot/thread/WRITER-HOME/head.json",
  ])("checks configured own identity when only the alias %s is present", async (path) => {
    write(pcs[0], path, "local owner");
    seed(path, "remote peer");
    await expect(pcs[0].mirror.syncOnce()).rejects.toMatchObject({ problem: "path-alias" });
    expect(read(pcs[0], path)).toBe("local owner");
    expect(drive.uploads).toEqual([]);
    expect(drive.downloads).toEqual([]);
  });

  it.runIf(process.platform === "win32")("rejects case aliases entirely on Drive before any transfer", async () => {
    seed("pictures/A.png", "first");
    seed("pictures/a.png", "second");
    seed("assets/earlier.png", "earlier transfer");
    await expect(pcs[0].mirror.syncOnce()).rejects.toMatchObject({ problem: "path-alias" });
    expect(drive.uploads).toEqual([]);
    expect(drive.downloads).toEqual([]);
  });

  it("rejects two paths with the same file identity before any transfer", async () => {
    const own = "devices/device-home.json";
    const peer = "devices/device-work.json";
    write(pcs[0], own, "local owner");
    linkSync(join(pcs[0].folder, own), join(pcs[0].folder, peer));
    seed(peer, "remote peer");
    await expect(pcs[0].mirror.syncOnce()).rejects.toMatchObject({ problem: "path-alias" });
    expect(read(pcs[0], own)).toBe("local owner");
    expect(drive.uploads).toEqual([]);
    expect(drive.downloads).toEqual([]);
  });

  it.runIf(process.platform === "win32").each(["missing", "existing"])("rejects an own head alias with a %s writer parent", async (kind) => {
    const own = "threads-v2/bot/thread/writer-home/head.json";
    const alias = "threads-v2/bot/thread/WRITER-HOME/head.json";
    if (kind === "existing") mkdirSync(dirname(join(pcs[0].folder, own)), { recursive: true });
    seed(alias, "remote peer head");
    await expect(pcs[0].mirror.syncOnce()).rejects.toMatchObject({ problem: "path-alias" });
    expect(existsSync(join(pcs[0].folder, own))).toBe(false);
    if (kind === "existing") expect(readdirSync(dirname(join(pcs[0].folder, own)))).toEqual([]);
    else expect(existsSync(dirname(join(pcs[0].folder, own)))).toBe(false);
    expect(drive.downloads).toEqual([]);
    expect(table(pcs[0]).files).toEqual({});
  });

  it("checks own file identity again after the download", async () => {
    const own = "devices/device-home.json";
    const peer = "devices/device-work.json";
    write(pcs[0], own, "local owner");
    seed(peer, "remote peer");
    drive.onDownload = () => linkSync(join(pcs[0].folder, own), join(pcs[0].folder, peer));
    await expect(pcs[0].mirror.syncOnce()).rejects.toMatchObject({ problem: "path-alias" });
    expect(read(pcs[0], own)).toBe("local owner");
    expect(read(pcs[0], peer)).toBe("local owner");
    expect(table(pcs[0]).files[peer]).toBeUndefined();
    expect(readdirSync(join(pcs[0].folder, "devices"))).toEqual(["device-home.json", "device-work.json"]);
  });

  it("stops the orphan after simultaneous first passes create two roots", async () => {
    for (const pc of pcs.slice(0, 2)) write(pc, `devices/${pc.ids.profileDeviceId}.json`, "local owner");
    await Promise.allSettled(pcs.slice(0, 2).map((pc) => pc.mirror.syncOnce()));
    const roots = [...drive.records.values()].filter(({ file }) => file.appProperties?.winkRoot === "1");
    expect(roots).toHaveLength(2);
    const orphan = pcs.slice(0, 2).find((pc) => table(pc).binding.rootId !== roots[0].file.id)!;
    const state = readFileSync(orphan.statePath, "utf8");
    drive.uploads.length = 0;
    drive.downloads.length = 0;
    await expect(orphan.mirror.syncOnce()).rejects.toMatchObject({ problem: "split-root" });
    expect(readFileSync(orphan.statePath, "utf8")).toBe(state);
    expect(drive.uploads).toEqual([]);
    expect(drive.downloads).toEqual([]);
    expect(read(orphan, `devices/${orphan.ids.profileDeviceId}.json`)).toBe("local owner");
  });

  it.each(["createdTime", "id"])("checks the oldest root by %s on a restarted mirror", async (kind) => {
    await pcs[0].mirror.syncOnce();
    const bound = drive.root();
    const other = drive.add("Other root", { winkRoot: "1" }, undefined, [], true);
    const record = drive.records.get(other.id)!;
    record.file.createdTime = kind === "createdTime" ? new Date(Date.parse(bound.createdTime) - 1).toISOString() : bound.createdTime;
    if (kind === "id") { drive.records.delete(other.id); record.file.id = "a-root"; drive.records.set(record.file.id, record); }
    write(pcs[0], "pictures/local.png", "preserve");
    const state = readFileSync(pcs[0].statePath, "utf8");
    await expect(mirrorFor(pcs[0]).syncOnce()).rejects.toMatchObject({ problem: "split-root" });
    expect(readFileSync(pcs[0].statePath, "utf8")).toBe(state);
    expect(drive.uploads).toEqual([]);
    expect(drive.downloads).toEqual([]);
    expect(drive.calls.at(-1)!.url.searchParams.get("q")).toContain("winkRoot");
  });

  it("reports a stuck download and keeps syncing later paths on every pass", async () => {
    const stuck = seed("pictures/big.png", "picture");
    const peers = ["threads-v2/bot/thread/writer-work/head.json", "devices/device-work.json"];
    for (const path of peers) seed(path, "peer");
    drive.onDownload = (file) => { if (file.id === stuck.id) throw new Error("simulated transport failure"); };
    for (let pass = 0; pass < 3; pass++) {
      const summary = await pcs[0].mirror.syncOnce();
      expect(summary.failed).toEqual(["pictures/big.png"]);
      expect(summary.downloaded).toEqual(pass === 0 ? peers : []);
      for (const path of peers) expect(read(pcs[0], path)).toBe("peer");
      expect(table(pcs[0]).files["pictures/big.png"]).toBeUndefined();
    }
  });

  it.each(["create", "update"])("reports a failed %s and still downloads later paths", async (kind) => {
    const path = kind === "create" ? "assets/local.png" : "changes/000000000001-device-home-op.json";
    write(pcs[0], path, "local owner");
    if (kind === "update") seed(path, "old remote");
    seed("devices/device-work.json", "peer");
    const client = createDriveClient({ getAccessToken: async () => "test-access", fetch: async (input, init) => {
      if (init?.method === (kind === "create" ? "POST" : "PATCH")) return new Response(null, { status: 503 });
      return drive.fetch(input, init);
    } });
    const summary = await mirrorFor(pcs[0], { client }).syncOnce();
    expect(summary.failed).toEqual([path]);
    expect(summary.downloaded).toEqual(["devices/device-work.json"]);
    expect(read(pcs[0], path)).toBe("local owner");
    expect(table(pcs[0]).files[path]).toBeUndefined();
  });

  it("keeps binding errors fatal when a transfer also fails", async () => {
    const stuck = seed("pictures/big.png", "picture");
    seed("devices/device-work.json", "peer");
    drive.onDownload = (file) => {
      if (file.id !== stuck.id) return;
      const state = table(pcs[0]);
      state.binding.generation++;
      writeFileSync(pcs[0].statePath, JSON.stringify(state));
      throw new Error("simulated transport failure");
    };
    await expect(pcs[0].mirror.syncOnce()).rejects.toMatchObject({ problem: "binding" });
    expect(existsSync(join(pcs[0].folder, "devices/device-work.json"))).toBe(false);
  });

  it("releases the table guard after a rejected pass", async () => {
    await pcs[0].mirror.syncOnce();
    const state = readFileSync(pcs[0].statePath, "utf8");
    writeFileSync(pcs[0].statePath, "{");
    await expect(pcs[0].mirror.syncOnce()).rejects.toMatchObject({ problem: "corrupt-table" });
    writeFileSync(pcs[0].statePath, state);
    await pcs[0].mirror.syncOnce();
    await mirrorFor(pcs[0]).syncOnce();
  });

  it.each(["owner", "path", "generation", "root"])("fails closed when the table's %s changes", async (kind) => {
    write(pcs[0], "devices/device-home.json", "local");
    await pcs[0].mirror.syncOnce();
    const state = table(pcs[0]);
    if (kind === "owner") state.binding.owner.sub = "account-b";
    if (kind === "path") state.binding.mirrorPath = pcs[1].folder;
    if (kind === "generation") state.binding.generation++;
    if (kind === "root") state.binding.rootId = "another-root";
    const changed = JSON.stringify(state);
    writeFileSync(pcs[0].statePath, changed);
    const calls = drive.calls.length;
    await expect(pcs[0].mirror.syncOnce()).rejects.toMatchObject({ problem: "binding" });
    expect(drive.calls).toHaveLength(calls);
    expect(readFileSync(pcs[0].statePath, "utf8")).toBe(changed);
    expect(read(pcs[0], "devices/device-home.json")).toBe("local");
  });

  it("rejects different owner and mirror arguments after restart", async () => {
    await pcs[0].mirror.syncOnce();
    const calls = drive.calls.length;
    await expect(mirrorFor(pcs[0], { owner: { ...OWNER, sub: "account-b" } }).syncOnce()).rejects.toBeInstanceOf(DriveMirrorError);
    await expect(mirrorFor(pcs[0], { mirrorPath: pcs[1].folder }).syncOnce()).rejects.toMatchObject({ problem: "binding" });
    expect(drive.calls).toHaveLength(calls);
  });

  it.each(["{", "null", '{"version":99}', '{"version":1,"binding":{}}'])("never resets a corrupt table %s", async (body) => {
    writeFileSync(pcs[0].statePath, body);
    await expect(pcs[0].mirror.syncOnce()).rejects.toMatchObject({ problem: "corrupt-table" });
    expect(readFileSync(pcs[0].statePath, "utf8")).toBe(body);
    expect(drive.calls).toEqual([]);
  });

  it("does not become a new PC when a bound table disappears", async () => {
    await pcs[0].mirror.syncOnce();
    unlinkSync(pcs[0].statePath);
    const calls = drive.calls.length;
    await expect(pcs[0].mirror.syncOnce()).rejects.toMatchObject({ problem: "missing-table" });
    expect(existsSync(pcs[0].statePath)).toBe(false);
    expect(drive.calls).toHaveLength(calls);
  });

  it.each(["devices/device-home.json", "assets/a.png"])("recovers a create-before-save crash with duplicate %s files", async (path) => {
    write(pcs[0], path, "local");
    drive.root();
    drive.onCreate = (file) => {
      drive.onCreate = undefined;
      drive.add(file.name, file.appProperties ?? {}, Buffer.from("local"), [drive.root().id]);
      throw new Error("simulated crash after Drive commit");
    };
    expect((await pcs[0].mirror.syncOnce()).failed).toEqual([path]);
    expect(table(pcs[0]).files[path]).toBeUndefined();
    const copies = [...drive.records.values()].filter(({ file }) => decodeDrivePath(file.name) === path);
    expect(copies).toHaveLength(2);
    const summary = await mirrorFor(pcs[0]).syncOnce();
    const selected = path.startsWith("assets/") ? copies[0] : copies[1];
    expect(summary.duplicates).toEqual([{ path, selectedId: selected.file.id, ids: path.startsWith("assets/") ? copies.map(({ file }) => file.id) : copies.toReversed().map(({ file }) => file.id) }]);
    expect(table(pcs[0]).files[path].driveId).toBe(selected.file.id);
    expect(read(pcs[0], path)).toBe("local");
    expect(copies.every(({ bytes, file }) => bytes.toString() === "local" && drive.records.has(file.id))).toBe(true);
    expect(drive.uploads).toHaveLength(1);
  });

  it("keeps the oldest write-once duplicate and reports differing data", async () => {
    const first = seed("assets/a.png", "oldest");
    const second = seed("assets/a.png", "newer variant");
    const summary = await pcs[0].mirror.syncOnce();
    expect(summary.duplicates[0].selectedId).toBe(first.id);
    expect(summary.conflicts).toEqual(["assets/a.png"]);
    expect(read(pcs[0], "assets/a.png")).toBe("oldest");
    expect(drive.records.get(second.id)!.bytes.toString()).toBe("newer variant");
  });

  it("downloads the highest-generation peer chat head even when an older copy was modified later", async () => {
    const path = "threads-v2/bot/thread/writer-work/head.json";
    const head = (generation: number) => JSON.stringify({
      v: 2, threadId: "thread", writerId: "writer-work", generation,
      sealedThrough: generation, firstSeq: generation + 1, lastSeq: generation, seen: {}, versions: [],
    });
    const highest = seed(path, head(3));
    const older = seed(path, head(2));
    await pcs[0].mirror.syncOnce();
    expect(read(pcs[0], path)).toBe(head(3));
    expect(table(pcs[0]).files[path].driveId).toBe(highest.id);
    drive.edit(highest.id, Buffer.from(head(1)));
    await mirrorFor(pcs[0]).syncOnce();
    expect(read(pcs[0], path)).toBe(head(2));
    expect(table(pcs[0]).files[path].driveId).toBe(older.id);
    expect(drive.records.get(highest.id)?.bytes.toString()).toBe(head(1));
  });

  it("lands a readable peer head while retrying an unreadable Drive duplicate", async () => {
    const path = "threads-v2/bot/thread/writer-work/head.json";
    const head = JSON.stringify({ v: 2, threadId: "thread", writerId: "writer-work", generation: 2,
      sealedThrough: 1, firstSeq: 2, lastSeq: 1, seen: {}, versions: [] });
    const unreadable = seed(path, "older duplicate");
    const readable = seed(path, head);
    const denied = vi.fn(() => Response.json({ error: {} }, { status: 403 }));
    const client = createDriveClient({ getAccessToken: async () => "test-access", fetch: async (input, init) => {
      const url = new URL(String(input));
      return url.searchParams.get("alt") === "media" && url.pathname.endsWith(`/${unreadable.id}`) ? denied() : withParents(input, init);
    } });
    const mirror = mirrorFor(pcs[0], { client });
    expect(await mirror.syncOnce()).toMatchObject({ downloaded: [path], failed: [path] });
    expect(read(pcs[0], path)).toBe(head);
    expect(table(pcs[0]).files[path].driveId).toBe(readable.id);
    expect(await mirror.syncOnce()).toMatchObject({ failed: [path] });
    expect(denied).toHaveBeenCalledTimes(2);
  });

  it("skips oversized Drive head metadata and cancels a media read that exceeds the head limit", async () => {
    const path = "threads-v2/bot/thread/writer-work/head.json";
    const head = JSON.stringify({ v: 2, threadId: "thread", writerId: "writer-work", generation: 2,
      sealedThrough: 1, firstSeq: 2, lastSeq: 1, seen: {}, versions: [] });
    const advertised = seed(path, "advertised oversized");
    drive.records.get(advertised.id)!.file.size = "4294967296";
    seed(path, head);
    let misreportedId: string | undefined;
    const requestedOversized = vi.fn(() => new Response("oversized"));
    const cancel = vi.fn();
    let chunks = 0;
    const client = createDriveClient({ getAccessToken: async () => "test-access", fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.searchParams.get("alt") === "media") {
        if (url.pathname.endsWith(`/${advertised.id}`)) return requestedOversized();
        if (url.pathname.endsWith(`/${misreportedId}`)) return new Response(new ReadableStream({
          pull(controller) {
            if (++chunks <= 4) controller.enqueue(new Uint8Array(512 * 1024));
            else controller.close();
          },
          cancel,
        }));
      }
      return withParents(input, init);
    } });
    const mirror = mirrorFor(pcs[0], { client });
    expect.soft((await mirror.syncOnce()).downloaded).toEqual([path]);
    expect.soft(requestedOversized).not.toHaveBeenCalled();
    misreportedId = seed(path, "misreported media size").id;
    const summary = await mirror.syncOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(summary.failed).toEqual([path]);
    expect(read(pcs[0], path)).toBe(head);
  });

  it("uses the newest own duplicate while preserving every remote copy", async () => {
    const first = seed("devices/device-home.json", "first");
    const second = seed("devices/device-home.json", "second");
    write(pcs[0], "devices/device-home.json", "latest local");
    const summary = await pcs[0].mirror.syncOnce();
    expect(summary.duplicates[0].selectedId).toBe(second.id);
    expect(drive.records.get(first.id)!.bytes.toString()).toBe("first");
    expect(drive.records.get(second.id)!.bytes.toString()).toBe("latest local");
  });

  it("never deletes data, cleans duplicates or removes table entries", async () => {
    const path = "devices/device-home.json";
    write(pcs[0], path, "own");
    seed("pictures/a.png", "picture");
    seed("pictures/a.png", "picture");
    await pcs[0].mirror.syncOnce();
    const state = table(pcs[0]);
    const ownId = state.files[path].driveId;
    unlinkSync(join(pcs[0].folder, path));
    drive.records.get(state.files["pictures/a.png"].driveId)!.file.trashed = true;
    await pcs[0].mirror.syncOnce();
    expect(drive.records.has(ownId)).toBe(true);
    expect(read(pcs[0], "pictures/a.png")).toBe("picture");
    expect(table(pcs[0]).files[path]).toEqual(state.files[path]);
    expect(drive.calls.every((call) => call.method !== "DELETE")).toBe(true);
    expect(drive.records.size).toBe(4);
  });

  it("does not replace a disappeared remote root", async () => {
    write(pcs[0], "assets/a.png", "safe");
    await pcs[0].mirror.syncOnce();
    drive.records.get(drive.root().id)!.file.trashed = true;
    const roots = [...drive.records.values()].filter(({ file }) => file.appProperties?.winkRoot === "1").length;
    await expect(pcs[0].mirror.syncOnce()).rejects.toMatchObject({ problem: "split-root" });
    expect(read(pcs[0], "assets/a.png")).toBe("safe");
    expect([...drive.records.values()].filter(({ file }) => file.appProperties?.winkRoot === "1")).toHaveLength(roots);
  });

  it("refuses a missing local mirror and never recreates it", async () => {
    const moved = `${pcs[0].folder}-saved`;
    renameSync(pcs[0].folder, moved);
    try {
      await expect(pcs[0].mirror.syncOnce()).rejects.toMatchObject({ problem: "mirror-unavailable" });
      expect(existsSync(pcs[0].folder)).toBe(false);
      expect(drive.calls).toEqual([]);
    } finally { renameSync(moved, pcs[0].folder); }
  });

  it("rejects junctions inside the mirror", async () => {
    symlinkSync(pcs[1].folder, join(pcs[0].folder, "pictures"), process.platform === "win32" ? "junction" : "dir");
    await expect(pcs[0].mirror.syncOnce()).rejects.toMatchObject({ problem: "unsafe-path" });
    expect(drive.uploads).toEqual([]);
  });

  it("requires the table outside the mirror, including through a junction", () => {
    expect(() => mirrorFor(pcs[0], { statePath: join(pcs[0].folder, "table.json") })).toThrow(DriveMirrorError);
    const alias = join(root, "alias");
    symlinkSync(pcs[0].folder, alias, process.platform === "win32" ? "junction" : "dir");
    expect(() => mirrorFor(pcs[0], { statePath: join(alias, "table.json") })).toThrow(DriveMirrorError);
    expect(() => mirrorFor(pcs[0], { mirrorPath: alias, statePath: join(pcs[0].folder, "table.json") })).toThrow(DriveMirrorError);
  });

  it("rejects stale downloads after a generation change", async () => {
    const path = "devices/device-work.json";
    seed(path, "peer");
    write(pcs[0], path, "local old");
    drive.onDownload = () => { const state = table(pcs[0]); state.binding.generation++; writeFileSync(pcs[0].statePath, JSON.stringify(state)); };
    await expect(pcs[0].mirror.syncOnce()).rejects.toMatchObject({ problem: "binding" });
    expect(read(pcs[0], path)).toBe("local old");
    expect(table(pcs[0]).files[path]).toBeUndefined();
  });

  it("rejects stale root-create completions after an owner change", async () => {
    drive.onCreate = () => { const state = table(pcs[0]); state.binding.owner.sub = "account-b"; writeFileSync(pcs[0].statePath, JSON.stringify(state)); };
    write(pcs[0], "assets/a.png", "account-a data");
    await expect(pcs[0].mirror.syncOnce()).rejects.toMatchObject({ problem: "binding" });
    expect(drive.uploads).toEqual([]);
    expect(table(pcs[0]).binding.rootId).toBeNull();
  });

  it("rejects bytes that no longer match the listed checksum and still finishes the pass", async () => {
    const remote = seed("devices/device-work.json", "listed");
    seed("devices/device-laptop.json", "laptop");
    const client = createDriveClient({ getAccessToken: async () => "test-access", fetch: drive.fetch });
    const mirror = mirrorFor(pcs[0], { client: { ...client, downloadFile: async (id, size) => { if (id === remote.id) drive.edit(remote.id, Buffer.from("changed")); return client.downloadFile(id, size); } } });
    const summary = await mirror.syncOnce();
    expect(summary.failed).toEqual(["devices/device-work.json"]);
    expect(summary.downloaded).toEqual(["devices/device-laptop.json"]);
    expect(existsSync(join(pcs[0].folder, "devices/device-work.json"))).toBe(false);
    expect(Object.keys(table(pcs[0]).files)).toEqual(["devices/device-laptop.json"]);
  });

  it("preserves a write-once file that appears during download", async () => {
    seed("pictures/a.png", "remote");
    drive.onDownload = () => write(pcs[0], "pictures/a.png", "new local");
    const summary = await pcs[0].mirror.syncOnce();
    expect(summary.conflicts).toEqual(["pictures/a.png"]);
    expect(read(pcs[0], "pictures/a.png")).toBe("new local");
    expect(summary.downloaded).toEqual([]);
    expect(readdirSync(join(pcs[0].folder, "pictures"))).toEqual(["a.png"]);
  });

  it("ignores temporary, unmanaged and hash-mismatched remote files", async () => {
    seed("pictures/a.png.1.tmp", "partial");
    seed("notes.txt", "unknown");
    drive.add(encodeDrivePath("pictures/a.png"), { ph: "wrong" }, Buffer.from("unmanaged"), [drive.root().id]);
    drive.add("..%2Foutside", {}, Buffer.from("unsafe"), [drive.root().id]);
    write(pcs[0], "notes.txt", "keep local");
    const summary = await pcs[0].mirror.syncOnce();
    expect(summary.uploaded).toEqual([]);
    expect(summary.downloaded).toEqual([]);
    expect(summary.skipped).toHaveLength(4);
    expect(read(pcs[0], "notes.txt")).toBe("keep local");
  });

  it("coalesces a pass and rejects a second mirror using the same table", async () => {
    seed("pictures/a.png", "remote");
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    drive.onDownload = async () => { entered(); await gate; };
    const first = pcs[0].mirror.syncOnce();
    await started;
    expect(pcs[0].mirror.syncOnce()).toBe(first);
    await expect(mirrorFor(pcs[0]).syncOnce()).rejects.toMatchObject({ problem: "busy" });
    release();
    await first;
  });

  it.each(["EBUSY", "EPERM"])("retries an atomic rename on %s", async (code) => {
    const source = join(root, "download.tmp");
    const target = join(root, "download.json");
    writeFileSync(source, "whole new file");
    writeFileSync(target, "old");
    let attempts = 0;
    await renameDriveFile(source, target, () => {}, (from, to) => {
      if (++attempts < 3) { expect(readFileSync(to, "utf8")).toBe("old"); throw Object.assign(new Error("busy"), { code }); }
      renameSync(from, to);
    });
    expect(attempts).toBe(3);
    expect(readFileSync(target, "utf8")).toBe("whole new file");
    expect(existsSync(source)).toBe(false);
  });

  it("stops a busy rename retry if its binding becomes stale", async () => {
    let checks = 0;
    let attempts = 0;
    await expect(renameDriveFile("source", "target", () => { if (++checks === 2) throw new DriveMirrorError("binding"); }, () => { attempts++; throw Object.assign(new Error("busy"), { code: "EPERM" }); })).rejects.toMatchObject({ problem: "binding" });
    expect(attempts).toBe(1);
  });

  it("uses a constant number of Drive calls on an idle pass", async () => {
    for (let i = 0; i < 6; i++) write(pcs[0], `pictures/p${i}.png`, `file-${i}`);
    await pcs[0].mirror.syncOnce();
    const before = drive.calls.length;
    const summary = await pcs[0].mirror.syncOnce();
    expect(summary.skipped).toHaveLength(6);
    expect(summary.retryAfterMs).toBeNull();
    expect(drive.calls.slice(before).map((call) => call.url.pathname)).toEqual([
      `/drive/v3/files/${drive.root().id}`, "/drive/v3/files", "/drive/v3/changes",
    ]);
  });

  it("transfers a changed file without listing the rest", async () => {
    for (let i = 0; i < 4; i++) write(pcs[0], `pictures/p${i}.png`, "same");
    write(pcs[0], "devices/device-home.json", "own");
    await pcs[0].mirror.syncOnce();
    write(pcs[0], "devices/device-home.json", "edited");
    const before = drive.calls.length;
    const summary = await pcs[0].mirror.syncOnce();
    expect(summary.uploaded).toEqual(["devices/device-home.json"]);
    expect(summary.retryAfterMs).toBeNull();
    const calls = drive.calls.slice(before);
    expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(1);
    expect(calls.some((call) => call.url.searchParams.get("q")?.includes("in parents"))).toBe(false);
  });

  describe("local change detection", () => {
    const path = "devices/device-home.json";
    const peerPath = "devices/device-work.json";
    const age = (pc: PC, file: string, seconds: number) => {
      const at = new Date(Date.now() - seconds * 1_000);
      utimesSync(join(pc.folder, ...file.split("/")), at, at);
    };
    const remoteText = (file: string) => [...drive.records.values()].find((record) => decodeDrivePath(record.file.name) === file)!.bytes.toString();

    beforeEach(async () => {
      write(pcs[0], path, "own-1");
      age(pcs[0], path, 60);
      await pcs[0].mirror.syncOnce();
      await pcs[1].mirror.syncOnce();
    });

    it("uploads new content with a new size", async () => {
      write(pcs[0], path, "own-longer");
      age(pcs[0], path, 30);
      expect((await pcs[0].mirror.syncOnce()).uploaded).toEqual([path]);
      await pcs[1].mirror.syncOnce();
      expect(read(pcs[1], path)).toBe("own-longer");
    });

    it("uploads same-size content with a new mtime", async () => {
      write(pcs[0], path, "own-2");
      age(pcs[0], path, 30);
      expect((await pcs[0].mirror.syncOnce()).uploaded).toEqual([path]);
      await pcs[1].mirror.syncOnce();
      expect(read(pcs[1], path)).toBe("own-2");
    });

    it("downloads a deleted peer file again", async () => {
      age(pcs[1], path, 60);
      await pcs[1].mirror.syncOnce();
      unlinkSync(join(pcs[1].folder, ...path.split("/")));
      expect((await pcs[1].mirror.syncOnce()).downloaded).toEqual([path]);
      expect(read(pcs[1], path)).toBe("own-1");
    });

    it("uploads a file restored after delete with its old size and mtime", async () => {
      const at = statSync(join(pcs[0].folder, ...path.split("/"))).mtime;
      unlinkSync(join(pcs[0].folder, ...path.split("/")));
      expect((await pcs[0].mirror.syncOnce()).uploaded).toEqual([]);
      write(pcs[0], path, "own-9");
      utimesSync(join(pcs[0].folder, ...path.split("/")), at, at);
      expect((await pcs[0].mirror.syncOnce()).uploaded).toEqual([path]);
      expect(remoteText(path)).toBe("own-9");
    });

    it("trusts size and mtime for a file it already hashed until restart", async () => {
      const hashes: DriveHashes = new Map();
      await mirrorFor(pcs[0], { hashes }).syncOnce();
      const at = statSync(join(pcs[0].folder, ...path.split("/"))).mtime;
      write(pcs[0], path, "own-2");
      utimesSync(join(pcs[0].folder, ...path.split("/")), at, at);
      expect((await mirrorFor(pcs[0], { hashes }).syncOnce()).uploaded).toEqual([]);
      expect(remoteText(path)).toBe("own-1");
      expect((await mirrorFor(pcs[0]).syncOnce()).uploaded).toEqual([path]);
      expect(remoteText(path)).toBe("own-2");
    });

    it("judges local files by the cached hash on a full listing and still finds missed remote changes", async () => {
      seed(peerPath, "peer-1");
      await pcs[0].mirror.syncOnce();
      const at = statSync(join(pcs[0].folder, ...path.split("/"))).mtime;
      write(pcs[0], path, "own-2");
      utimesSync(join(pcs[0].folder, ...path.split("/")), at, at);
      const peer = [...drive.records.values()].find((record) => decodeDrivePath(record.file.name) === peerPath)!;
      drive.edit(peer.file.id, Buffer.from("peer-2"));
      const state = JSON.parse(readFileSync(pcs[0].statePath, "utf8"));
      state.changeToken = "missing-cursor";
      writeFileSync(pcs[0].statePath, JSON.stringify(state));
      const summary = await pcs[0].mirror.syncOnce();
      expect(summary.uploaded).toEqual([]);
      expect(summary.downloaded).toEqual([peerPath]);
      expect(read(pcs[0], peerPath)).toBe("peer-2");
    });
  });

  it("ignores changes outside the root", async () => {
    for (let i = 0; i < 4; i++) write(pcs[0], `pictures/p${i}.png`, "same");
    await pcs[0].mirror.syncOnce();
    drive.add("outside.txt", {}, Buffer.from("other"));
    const inside = seed("devices/device-work.json", "peer");
    const before = drive.calls.length;
    const summary = await pcs[0].mirror.syncOnce();
    expect(summary.downloaded).toEqual(["devices/device-work.json"]);
    expect(summary.uploaded).toEqual([]);
    expect(existsSync(join(pcs[0].folder, "outside.txt"))).toBe(false);
    expect(read(pcs[0], "devices/device-work.json")).toBe("peer");
    expect(drive.records.get(inside.id)!.bytes.toString()).toBe("peer");
    const calls = drive.calls.slice(before);
    expect(calls.some((call) => call.url.pathname === "/drive/v3/changes")).toBe(true);
    expect(calls.some((call) => call.url.searchParams.get("q")?.includes("in parents"))).toBe(false);
  });

  it("lists everything once when the cursor is rejected, then idles", async () => {
    for (const path of ["pictures/a.png", "pictures/b.png", "pictures/c.png"]) write(pcs[0], path, path);
    await pcs[0].mirror.syncOnce();
    const state = JSON.parse(readFileSync(pcs[0].statePath, "utf8"));
    state.changeToken = "missing-cursor";
    writeFileSync(pcs[0].statePath, JSON.stringify(state));
    const before = drive.calls.length;
    await pcs[0].mirror.syncOnce();
    const recovery = drive.calls.slice(before);
    expect(recovery.some((call) => call.url.pathname === "/drive/v3/changes" && call.url.searchParams.get("pageToken") === "missing-cursor")).toBe(true);
    expect(recovery.some((call) => call.url.searchParams.get("q")?.includes("in parents"))).toBe(true);
    const idleAt = drive.calls.length;
    await pcs[0].mirror.syncOnce();
    expect(drive.calls.slice(idleAt).map((call) => call.url.pathname)).toEqual([
      `/drive/v3/files/${table(pcs[0]).binding.rootId}`, "/drive/v3/files", "/drive/v3/changes",
    ]);
  });

  it("does not call a brand-new root split when search has not listed it", async () => {
    drive.onCreate = (file) => { if (file.appProperties?.winkRoot === "1") drive.hiddenFromSearch.add(file.id); };
    write(pcs[0], "devices/device-home.json", "own");
    const summary = await pcs[0].mirror.syncOnce();
    expect(summary.uploaded).toEqual(["devices/device-home.json"]);
    expect(summary.retryAfterMs).toBeNull();
    expect(drive.calls.some((call) => call.url.pathname === `/drive/v3/files/${table(pcs[0]).binding.rootId}` && call.url.searchParams.get("alt") !== "media")).toBe(true);
    drive.onCreate = undefined;
  });

  it("retries soon when the new root is missing from both search and files.get", async () => {
    drive.missGets = 1;
    drive.onCreate = (file) => { if (file.appProperties?.winkRoot === "1") drive.hiddenFromSearch.add(file.id); };
    write(pcs[0], "pictures/a.png", "local");
    const summary = await pcs[0].mirror.syncOnce();
    expect(summary.retryAfterMs).toBe(1_000);
    expect(summary.uploaded).toEqual([]);
    expect(read(pcs[0], "pictures/a.png")).toBe("local");
    expect(drive.uploads).toEqual([]);
    const next = await pcs[0].mirror.syncOnce();
    expect(next.uploaded).toEqual(["pictures/a.png"]);
    expect(next.retryAfterMs).toBeNull();
    drive.onCreate = undefined;
  });

  it("backs off once when Drive returns a 429 storm", async () => {
    drive.root();
    for (let i = 0; i < 6; i++) write(pcs[0], `pictures/p${i}.png`, `p${i}`);
    await pcs[0].mirror.syncOnce();
    const uploads = drive.uploads.length;
    const before = drive.calls.length;
    drive.responses.push(new Response("private-quota-detail", { status: 429, headers: { "retry-after": "9" } }));
    const summary = await pcs[0].mirror.syncOnce();
    expect(summary.retryAfterMs).toBe(9_000);
    expect(summary.failed).toEqual([]);
    expect(summary.uploaded).toEqual([]);
    expect(drive.calls).toHaveLength(before + 1);
    expect(drive.uploads).toHaveLength(uploads);
    expect(JSON.stringify(summary)).not.toContain("private-quota-detail");
  });

  it("honors Retry-After and otherwise backs off up to five minutes", async () => {
    drive.root();
    const waits: Array<number | null> = [];
    for (let i = 0; i < 10; i++) {
      drive.responses.push(new Response(null, { status: 429 }));
      waits.push((await pcs[0].mirror.syncOnce()).retryAfterMs);
    }
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000]);
    drive.responses.push(new Response(null, { status: 429, headers: { "retry-after": "12" } }));
    expect((await pcs[0].mirror.syncOnce()).retryAfterMs).toBe(12_000);
    expect((await pcs[0].mirror.syncOnce()).retryAfterMs).toBeNull();
    drive.responses.push(new Response(null, { status: 429 }));
    expect((await pcs[0].mirror.syncOnce()).retryAfterMs).toBe(1_000);
  });

  it("caps a Retry-After header at five minutes", async () => {
    drive.root();
    drive.responses.push(new Response(null, { status: 429, headers: { "retry-after": "86400" } }));
    expect((await pcs[0].mirror.syncOnce()).retryAfterMs).toBe(300_000);
    const soon = new Date(Date.now() + 30_000).toUTCString();
    drive.responses.push(new Response(null, { status: 429, headers: { "retry-after": soon } }));
    const wait = (await pcs[0].mirror.syncOnce()).retryAfterMs ?? 0;
    expect(wait).toBeGreaterThanOrEqual(20_000);
    expect(wait).toBeLessThanOrEqual(30_000);
    const far = new Date("2099-01-01T00:00:00.000Z").toUTCString();
    drive.responses.push(new Response(null, { status: 429, headers: { "retry-after": far } }));
    expect((await pcs[0].mirror.syncOnce()).retryAfterMs).toBe(300_000);
  });

  it.each(["devices/device-work.json", "pictures/a.png"])("restores a missing local %s after the cursor exists", async (path) => {
    seed(path, path);
    await pcs[0].mirror.syncOnce();
    unlinkSync(join(pcs[0].folder, ...path.split("/")));
    const summary = await pcs[0].mirror.syncOnce();
    expect(summary.downloaded).toEqual([path]);
    expect(read(pcs[0], path)).toBe(path);
  });

  it("does not read or write a file that left the mirror root", async () => {
    const path = "devices/device-work.json";
    const file = seed(path, "peer");
    await pcs[0].mirror.syncOnce();
    const record = drive.records.get(file.id)!;
    record.parents = ["elsewhere"];
    drive.edit(file.id, Buffer.from("external"));
    const downloads = drive.downloads.length;
    const summary = await pcs[0].mirror.syncOnce();
    expect(summary.downloaded).not.toContain(path);
    expect(read(pcs[0], path)).toBe("peer");
    expect(drive.records.get(file.id)!.bytes.toString()).toBe("external");
    expect(drive.downloads).toHaveLength(downloads);
    expect(drive.uploads.filter((upload) => upload.id === file.id)).toEqual([]);
    const placed = drive.calls.find((call) => call.method === "GET" && call.url.pathname === `/drive/v3/files/${file.id}` && call.url.searchParams.get("alt") !== "media");
    expect(placed?.url.searchParams.get("fields")).toContain("parents");
  });

  it("stops the pass on a rate-limit 403 and continues after a plain 403", async () => {
    drive.root();
    write(pcs[0], "assets/a.png", "asset");
    write(pcs[0], "pictures/b.png", "picture");
    seed("devices/device-laptop.json", "peer");
    const limited = createDriveClient({
      getAccessToken: async () => "test-access",
      fetch: async (input, init) => init?.method === "POST"
        ? new Response(JSON.stringify({ error: { errors: [{ domain: "usageLimits", reason: "userRateLimitExceeded" }] } }), { status: 403, headers: { "retry-after": "3" } })
        : drive.fetch(input, init),
    });
    const stopped = await mirrorFor(pcs[0], { client: limited }).syncOnce();
    expect(stopped.retryAfterMs).toBe(3_000);
    expect(stopped.uploaded).toEqual([]);
    expect(stopped.downloaded).toEqual([]);
    expect(existsSync(join(pcs[0].folder, "devices/device-laptop.json"))).toBe(false);
    write(pcs[1], "assets/a.png", "asset");
    const plain = createDriveClient({
      getAccessToken: async () => "test-access",
      fetch: async (input, init) => init?.method === "POST"
        ? new Response(JSON.stringify({ error: { errors: [{ domain: "global", reason: "forbidden" }] } }), { status: 403 })
        : drive.fetch(input, init),
    });
    const continued = await mirrorFor(pcs[1], { client: plain }).syncOnce();
    expect(continued.failed).toEqual(["assets/a.png"]);
    expect(continued.downloaded).toEqual(["devices/device-laptop.json"]);
    expect(continued.retryAfterMs).toBeNull();
    expect(read(pcs[1], "assets/a.png")).toBe("asset");
  });

  it("holds uploads on a full Drive, keeps downloading, and uploads once Drive has space", async () => {
    drive.root();
    write(pcs[0], "assets/a.png", "asset");
    write(pcs[0], "devices/device-home.json", "own");
    const peer = seed("devices/device-laptop.json", "peer");
    drive.full = true;
    const attempts = () => drive.calls.filter((call) => call.url.pathname.startsWith("/upload/")).length;
    const full = await pcs[0].mirror.syncOnce();
    expect(full).toMatchObject({ driveFull: true, uploaded: [], failed: [], retryAfterMs: null, downloaded: ["devices/device-laptop.json"] });
    expect(attempts()).toBe(1);
    drive.edit(peer.id, Buffer.from("peer 2"));
    const held = await mirrorFor(pcs[0], { uploads: false }).syncOnce();
    expect(held).toMatchObject({ driveFull: true, uploaded: [], downloaded: ["devices/device-laptop.json"] });
    expect(read(pcs[0], "devices/device-laptop.json")).toBe("peer 2");
    expect(attempts()).toBe(1);
    drive.full = false;
    const caught = await pcs[0].mirror.syncOnce();
    expect(caught.driveFull).toBe(false);
    expect(caught.uploaded.sort()).toEqual(["assets/a.png", "devices/device-home.json"]);
    expect((await mirrorFor(pcs[0], { uploads: false }).syncOnce()).driveFull).toBe(false);
  });

  it("keeps a rate limit apart from a full Drive", async () => {
    drive.root();
    write(pcs[0], "assets/a.png", "asset");
    drive.responses.push(new Response(null, { status: 429 }));
    expect(await pcs[0].mirror.syncOnce()).toMatchObject({ retryAfterMs: 1_000, driveFull: false });
  });

  it("reports the extra root and keeps both", async () => {
    await pcs[0].mirror.syncOnce();
    const oldest = drive.root();
    const extra = drive.add("Other root", { winkRoot: "1" }, undefined, [], true);
    const summary = await pcs[0].mirror.syncOnce();
    expect(summary.duplicates).toEqual([{ path: "", selectedId: oldest.id, ids: [oldest.id, extra.id] }]);
    expect(summary.retryAfterMs).toBeNull();
    writeFileSync(pcs[1].statePath, JSON.stringify({ version: 1, binding: { owner: OWNER, rootId: extra.id, mirrorPath: pcs[1].folder, generation: 1 }, files: {}, syncedAt: 100 }));
    await expect(mirrorFor(pcs[1]).syncOnce()).rejects.toMatchObject({ problem: "split-root" });
    expect(drive.records.has(oldest.id)).toBe(true);
    expect(drive.records.has(extra.id)).toBe(true);
    expect(drive.calls.every((call) => call.method !== "DELETE")).toBe(true);
    expect(JSON.parse(readFileSync(pcs[1].statePath, "utf8")).binding.rootId).toBe(extra.id);
  });

  it("stops when the root is trashed and deletes nothing locally or on Drive", async () => {
    write(pcs[0], "assets/a.png", "asset");
    write(pcs[0], "devices/device-home.json", "own");
    await pcs[0].mirror.syncOnce();
    const names = readdirSync(pcs[0].folder);
    const count = drive.records.size;
    const rootId = drive.root().id;
    drive.records.get(rootId)!.file.trashed = true;
    const before = drive.calls.length;
    await expect(pcs[0].mirror.syncOnce()).rejects.toMatchObject({ problem: "split-root" });
    expect(drive.calls.slice(before).map((call) => call.url.pathname)).toEqual([`/drive/v3/files/${rootId}`]);
    expect(readdirSync(pcs[0].folder)).toEqual(names);
    expect(read(pcs[0], "assets/a.png")).toBe("asset");
    expect(read(pcs[0], "devices/device-home.json")).toBe("own");
    expect(drive.records.size).toBe(count);
    expect(drive.calls.every((call) => call.method !== "DELETE")).toBe(true);
  });

  it("keeps the local file when its Drive copy is trashed or missing", async () => {
    const picture = seed("pictures/a.png", "picture");
    const device = seed("devices/device-work.json", "peer");
    await pcs[0].mirror.syncOnce();
    drive.trash(picture.id);
    drive.remove(device.id);
    await pcs[0].mirror.syncOnce();
    expect(read(pcs[0], "pictures/a.png")).toBe("picture");
    expect(read(pcs[0], "devices/device-work.json")).toBe("peer");
    expect(drive.calls.every((call) => call.method !== "DELETE")).toBe(true);
  });

  it("keeps syncing after a dropped connection and does not back off", async () => {
    drive.root();
    write(pcs[0], "assets/a.png", "asset");
    write(pcs[0], "pictures/b.png", "picture");
    seed("devices/device-work.json", "peer");
    let dropped = false;
    const client = createDriveClient({
      getAccessToken: async () => "test-access",
      fetch: async (input, init) => {
        if (!dropped && init?.method === "POST") { dropped = true; throw new Error("offline"); }
        return drive.fetch(input, init);
      },
    });
    const summary = await mirrorFor(pcs[0], { client }).syncOnce();
    expect(summary.failed).toEqual(["assets/a.png"]);
    expect(summary.downloaded).toEqual(["devices/device-work.json"]);
    expect(summary.uploaded).toEqual(["pictures/b.png"]);
    expect(summary.retryAfterMs).toBeNull();
    expect(read(pcs[0], "assets/a.png")).toBe("asset");
    expect(read(pcs[0], "devices/device-work.json")).toBe("peer");
  });

  describe("parallel uploads", () => {
    const pictures = Array.from({ length: 20 }, (_, index) => `pictures/p${String(index).padStart(2, "0")}.png`);
    const copies = (path: string) => [...drive.records.values()].filter(({ file }) => decodeDrivePath(file.name) === path).length;
    let flight = { live: 0, peak: 0, events: new Array<string>() };

    beforeEach(() => {
      flight = { live: 0, peak: 0, events: [] };
      drive.root();
    });

    function held(respond: (path: string, forward: () => Promise<Response>) => Promise<Response> = (_, forward) => forward()) {
      return createDriveClient({ getAccessToken: async () => "test-access", fetch: async (input, init) => {
        if (init?.method !== "POST" || !(init.body instanceof Blob)) return withParents(input, init);
        const path = decodeDrivePath(/"name":"([^"]+)"/.exec(await init.body.text())![1])!;
        flight.peak = Math.max(flight.peak, ++flight.live);
        flight.events.push(`start ${path}`);
        try {
          return await respond(path, async () => { await delay(25); return drive.fetch(input, init); });
        } finally {
          flight.live--;
          flight.events.push(`end ${path}`);
        }
      } });
    }

    const answer = async (status: number, reason: string) => {
      await delay(5);
      return Response.json({ error: { code: status, errors: [{ domain: "global", reason }] } }, { status });
    };

    it("keeps eight creates in flight and tracks every one", async () => {
      for (const path of pictures) write(pcs[0], path, path);
      const summary = await mirrorFor(pcs[0], { client: held() }).syncOnce();
      expect(flight.peak).toBe(8);
      expect(summary.uploaded.toSorted()).toEqual(pictures);
      expect(Object.keys(table(pcs[0]).files).toSorted()).toEqual(pictures);
      expect(drive.uploads).toHaveLength(20);
    });

    it("finishes each tier before the next starts", async () => {
      const tiers = [["devices/device-home.json"], ["workspace.json"], Array.from({ length: 10 }, (_, index) => `assets/a${index}.png`), pictures.slice(0, 10), ["memory-v2/bot/aaaaaaaaaaaa.json"], ["threads-v2/bot/thread/writer-home/head.json"]];
      for (const path of tiers.flat()) write(pcs[0], path, path);
      await mirrorFor(pcs[0], { client: held() }).syncOnce();
      for (const [index, tier] of tiers.entries()) {
        const first = Math.min(...tier.map((path) => flight.events.indexOf(`start ${path}`)));
        expect(first).toBeGreaterThanOrEqual(0);
        for (const path of tiers.slice(0, index).flat()) expect(flight.events.indexOf(`end ${path}`)).toBeLessThan(first);
      }
      expect(flight.peak).toBe(8);
    });

    it("takes one strike for a rate-limited batch, keeps its finished uploads, and adds no copies next pass", async () => {
      for (const path of pictures) write(pcs[0], path, path);
      let limited = new Set(pictures.slice(0, 6));
      const mirror = mirrorFor(pcs[0], { client: held((path, forward) => limited.has(path) ? answer(429, "rateLimitExceeded") : forward()) });
      const stopped = await mirror.syncOnce();
      expect(stopped.retryAfterMs).toBe(1_000);
      expect(stopped.uploaded.toSorted()).toEqual(pictures.slice(6, 8));
      expect(flight.events.filter((event) => event.startsWith("start "))).toHaveLength(8);
      expect(Object.keys(table(pcs[0]).files).toSorted()).toEqual(pictures.slice(6, 8));
      limited = new Set(pictures);
      expect((await mirror.syncOnce()).retryAfterMs).toBe(2_000);
      limited = new Set();
      const next = await mirror.syncOnce();
      expect(next.retryAfterMs).toBeNull();
      expect(next.uploaded.toSorted()).toEqual([...pictures.slice(0, 6), ...pictures.slice(8)]);
      expect(pictures.map(copies)).toEqual(pictures.map(() => 1));
      expect(Object.keys(table(pcs[0]).files).toSorted()).toEqual(pictures);
    });

    it("holds the rest when Drive fills mid-batch and still downloads", async () => {
      for (const path of pictures) write(pcs[0], path, path);
      seed("devices/device-work.json", "peer");
      const full = new Set(pictures.slice(0, 6));
      const summary = await mirrorFor(pcs[0], { client: held((path, forward) => full.has(path) ? answer(403, "storageQuotaExceeded") : forward()) }).syncOnce();
      expect(summary).toMatchObject({ driveFull: true, failed: [], retryAfterMs: null, downloaded: ["devices/device-work.json"] });
      expect(summary.uploaded.toSorted()).toEqual(pictures.slice(6, 8));
      expect(flight.events.filter((event) => event.startsWith("start "))).toHaveLength(8);
      const next = await mirrorFor(pcs[0]).syncOnce();
      expect(next.driveFull).toBe(false);
      expect(next.uploaded.toSorted()).toEqual([...pictures.slice(0, 6), ...pictures.slice(8)]);
      expect(pictures.map(copies)).toEqual(pictures.map(() => 1));
    });

    it("adopts creates that landed before a crash without a second copy", async () => {
      const batch = pictures.slice(0, 8);
      for (const path of batch) write(pcs[0], path, path);
      const lost = new Set(batch.slice(0, 4));
      const crashed = await mirrorFor(pcs[0], { client: held(async (path, forward) => {
        const response = await forward();
        if (lost.has(path)) throw new Error("simulated crash after Drive commit");
        return response;
      }) }).syncOnce();
      expect(crashed.failed.toSorted()).toEqual(batch.slice(0, 4));
      expect(Object.keys(table(pcs[0]).files).toSorted()).toEqual(batch.slice(4));
      const next = await mirrorFor(pcs[0]).syncOnce();
      expect(next.uploaded).toEqual([]);
      expect(next.duplicates).toEqual([]);
      expect(Object.keys(table(pcs[0]).files).toSorted()).toEqual(batch);
      expect(drive.uploads).toHaveLength(8);
    });

    it("loses nothing and adds no extra copies beside a PC uploading one at a time", async () => {
      for (const pc of pcs.slice(0, 2)) for (const path of pictures) write(pc, path, path);
      let queue: Promise<unknown> = Promise.resolve();
      const oneAtATime = createDriveClient({ getAccessToken: async () => "test-access", fetch: (input, init) => {
        if (init?.method !== "POST") return withParents(input, init);
        const response = queue.then(async () => { await delay(25); return drive.fetch(input, init); });
        queue = response.catch(() => undefined);
        return response;
      } });
      await Promise.all([mirrorFor(pcs[0], { client: held() }).syncOnce(), mirrorFor(pcs[1], { client: oneAtATime }).syncOnce()]);
      for (const pc of pcs) await mirrorFor(pc).syncOnce();
      for (const path of pictures) {
        expect(copies(path)).toBeGreaterThanOrEqual(1);
        expect(copies(path)).toBeLessThanOrEqual(2);
        expect(read(pcs[2], path)).toBe(path);
      }
      for (const pc of pcs) expect(Object.keys(table(pc).files).toSorted()).toEqual(pictures);
    });
  });
});

describe("Drive engine identities", () => {
  function localState(): string {
    const dataDir = join(root, "local-state");
    mkdirSync(dataDir);
    writeFileSync(join(dataDir, "profile-sync.json"), JSON.stringify({ deviceId: pcs[0].ids.profileDeviceId }));
    writeFileSync(join(dataDir, "memory-sync-v2.json"), JSON.stringify({ device: pcs[0].ids.memoryDeviceId, bots: {} }));
    const db = new DatabaseSync(join(dataDir, "messages.db"));
    db.exec("CREATE TABLE sync_v2_identity (id INTEGER PRIMARY KEY, device TEXT NOT NULL, writer TEXT NOT NULL)");
    db.prepare("INSERT INTO sync_v2_identity VALUES (1, ?, ?)").run(pcs[0].ids.profileDeviceId, pcs[0].ids.writerId);
    db.close();
    return dataDir;
  }

  it("reads saved identities without changing a byte or creating engine state", () => {
    const dataDir = localState();
    const files = readdirSync(dataDir);
    const before = files.map((name) => readFileSync(join(dataDir, name)));
    expect(readDriveOwnIds(dataDir)).toEqual(pcs[0].ids);
    expect(readdirSync(dataDir)).toEqual(files);
    expect(files.map((name) => readFileSync(join(dataDir, name)))).toEqual(before);
  });

  it("reads the committed writer from an open WAL without changing engine data", () => {
    const dataDir = localState();
    const path = join(dataDir, "messages.db");
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("UPDATE sync_v2_identity SET writer = 'writer-wal'");
      const files = ["profile-sync.json", "memory-sync-v2.json", "messages.db", "messages.db-wal"];
      const before = files.map((name) => readFileSync(join(dataDir, name)));
      expect(readDriveOwnIds(dataDir)).toEqual({ ...pcs[0].ids, writerId: "writer-wal" });
      expect(files.map((name) => readFileSync(join(dataDir, name)))).toEqual(before);
    } finally { db.close(); }
  });

  it("fails closed when the saved writer belongs to another device", () => {
    const dataDir = localState();
    const db = new DatabaseSync(join(dataDir, "messages.db"));
    db.exec("UPDATE sync_v2_identity SET device = 'another-device'");
    db.close();
    expect(() => readDriveOwnIds(dataDir)).toThrow(DriveIdentityError);
  });

  it.each(["profile-sync.json", "memory-sync-v2.json", "messages.db"])("does not replace missing %s", (name) => {
    const dataDir = localState();
    unlinkSync(join(dataDir, name));
    expect(() => readDriveOwnIds(dataDir)).toThrow(DriveIdentityError);
    expect(existsSync(join(dataDir, name))).toBe(false);
  });

  it.each(["profile-sync.json", "memory-sync-v2.json", "messages.db"])("does not repair corrupt %s", (name) => {
    const dataDir = localState();
    writeFileSync(join(dataDir, name), "broken");
    expect(() => readDriveOwnIds(dataDir)).toThrow(DriveIdentityError);
    expect(readFileSync(join(dataDir, name), "utf8")).toBe("broken");
  });
});

describe("checkpoints during catch-up", () => {
  const picture = (i: number) => `pictures/사진-${String(i).padStart(4, "0")}.png`;

  it("remembers finished uploads when the table save is cut and Drive still hides the files", async () => {
    const pc = pcs[0];
    for (let i = 0; i < 199; i++) write(pc, picture(i), `bytes-${i}`);
    const save = atomic.writeFileAtomic;
    const spy = vi.spyOn(atomic, "writeFileAtomic").mockImplementation((file, text, options) => {
      if (file === pc.statePath && String(text).includes(picture(0))) throw new Error("cut");
      save(file, text, options);
    });
    try {
      await expect(pc.mirror.syncOnce()).rejects.toThrow("cut");
    } finally {
      spy.mockRestore();
    }
    expect(table(pc).files).toEqual({});
    expect(drive.uploads).toHaveLength(199);
    for (const { id } of drive.uploads) drive.hiddenFromSearch.add(id);
    const journal = `${pc.statePath}.uploads`;
    writeFileSync(journal, '["pictures/partial', { flag: "a" });
    const resumed = await mirrorFor(pc).syncOnce();
    expect(resumed.uploaded).toEqual([]);
    expect(resumed.failed).toEqual([]);
    expect(Object.keys(table(pc).files)).toHaveLength(199);
    expect(existsSync(journal)).toBe(false);
    drive.hiddenFromSearch.clear();
    expect((await mirrorFor(pc).syncOnce()).duplicates).toEqual([]);
    expect(drive.uploads).toHaveLength(199);
  });

  it.each([["the first line", () => "\0".repeat(180)], ["one receipt", (kept: string) => kept.replace(/\n[^\n]+\n/, `\n${"\0".repeat(90)}\n`)]] as const)("syncs on after a power cut left %s of the receipts empty", async (_, cut) => {
    const pc = pcs[0];
    for (let i = 0; i < 3; i++) write(pc, picture(i), `bytes-${i}`);
    const save = atomic.writeFileAtomic;
    const spy = vi.spyOn(atomic, "writeFileAtomic").mockImplementation((file, text, options) => {
      if (file === pc.statePath && String(text).includes("pictures/")) throw new Error("cut");
      save(file, text, options);
    });
    try {
      await expect(pc.mirror.syncOnce()).rejects.toThrow("cut");
    } finally {
      spy.mockRestore();
    }
    const journal = `${pc.statePath}.uploads`;
    const kept = readFileSync(journal, "utf8");
    expect(kept.split("\n")).toHaveLength(5);
    writeFileSync(journal, cut(kept));
    write(pc, picture(3), "bytes-3");
    const next = await mirrorFor(pc).syncOnce();
    expect(next.failed).toEqual([]);
    expect(next.uploaded).toEqual([picture(3)]);
    expect(Object.keys(table(pc).files).toSorted()).toEqual([0, 1, 2, 3].map(picture));
    expect(existsSync(journal)).toBe(false);
    expect((await mirrorFor(pc).syncOnce()).duplicates).toEqual([]);
  });

  it("never replays or clears another account's uploads", async () => {
    const pc = pcs[0];
    await pc.mirror.syncOnce();
    const journal = `${pc.statePath}.uploads`;
    const other = JSON.stringify(["account-b", drive.root().id, 1]) + "\n";
    writeFileSync(journal, other);
    const calls = drive.calls.length;
    await expect(mirrorFor(pc).syncOnce()).rejects.toMatchObject({ problem: "binding" });
    expect(drive.calls).toHaveLength(calls);
    expect(readFileSync(journal, "utf8")).toBe(other);
  });

  it("records each batch of 200 files and the remainder before advancing the cursor", async () => {
    const pc = pcs[0];
    drive.pageSize = 500;
    for (let i = 0; i < 401; i++) seed(picture(i), `bytes-${i}`);
    const save = vi.spyOn(atomic, "writeFileAtomic");
    try {
      expect((await pc.mirror.syncOnce()).downloaded).toHaveLength(401);
      const writes = save.mock.calls.filter(([file]) => file === pc.statePath).map(([, text]) => {
        const snapshot = JSON.parse(String(text));
        return [Object.keys(snapshot.files).length, !!snapshot.changeToken];
      });
      expect(writes.filter(([count]) => count)).toEqual([[200, false], [400, false], [401, false], [401, true]]);
    } finally {
      save.mockRestore();
    }
  });

  it.each([1, 199, 200, 201, 207])("reopens the last durable table after Drive received file %i", async cut => {
    const pc = pcs[0];
    drive.pageSize = 500;
    drive.root();
    for (let i = 0; i < 207; i++) write(pc, picture(i), `bytes-${i}`);
    let snapshot: Buffer | undefined;
    const received = new FakeDrive();
    const root = received.root();
    drive.onCreate = () => {
      if (drive.records.size !== cut + 1) return;
      snapshot = readFileSync(pc.statePath);
      for (const { file, bytes } of drive.records.values()) {
        if (file.id !== root.id) received.add(file.name, file.appProperties ?? {}, Buffer.from(bytes), [root.id]);
      }
    };
    await pc.mirror.syncOnce();
    drive = received;
    drive.pageSize = 500;
    expect(drive.records.size).toBe(cut + 1);
    writeFileSync(pc.statePath, snapshot!);
    const resumed = await mirrorFor(pc).syncOnce();
    expect(resumed.failed).toEqual([]);
    expect(resumed.duplicates).toEqual([]);
    const { files } = table(pc);
    expect(drive.records.size).toBe(208);
    for (let i = 0; i < 207; i++) {
      const name = picture(i);
      const remote = drive.records.get(files[name].driveId)!;
      expect(remote.file.name).toBe(encodeDrivePath(name));
      expect(remote.bytes.toString()).toBe(`bytes-${i}`);
      expect(read(pc, name)).toBe(`bytes-${i}`);
    }
  });

  it("saves landed files even when the last listing throws", async () => {
    const pc = pcs[0];
    seed(picture(1), "bytes");
    const client = createDriveClient({ getAccessToken: async () => "test-access", fetch: withParents });
    vi.spyOn(client, "listChanges").mockRejectedValue(new Error("cut"));
    await expect(mirrorFor(pc, { client }).syncOnce()).rejects.toThrow("cut");
    expect(Object.keys(table(pc).files)).toEqual([picture(1)]);
  });

  it("saves earlier arrivals before deleting a superseded chat copy", async () => {
    const pc = pcs[0];
    const folder = "threads-v2/bot/thread/writer-work/";
    const stale = folder + "head.drive-" + "a".repeat(32) + ".json";
    write(pc, stale, "old");
    seed(picture(1), "first");
    seed(folder + "head.json", "new");
    const save = atomic.writeFileAtomic;
    const copies: boolean[] = [];
    const spy = vi.spyOn(atomic, "writeFileAtomic").mockImplementation((file, text, options) => {
      if (file === pc.statePath && String(text).includes(picture(1))) copies.push(existsSync(join(pc.folder, stale)));
      save(file, text, options);
    });
    try {
      await pc.mirror.syncOnce();
      expect(copies[0]).toBe(true);
      expect(existsSync(join(pc.folder, stale))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("saves earlier arrivals before replacing a local file or a Drive copy", async () => {
    const pc = pcs[0];
    const mine = "threads-v2/bot/thread/writer-home/head.json";
    const peer = "memory-v2/bot/bbbbbbbbbbbb.json";
    const earlier = seed(picture(1), "first");
    seed(peer, "new peer");
    seed(mine, "old home");
    write(pc, peer, "old peer");
    write(pc, mine, "new home");
    const client = createDriveClient({ getAccessToken: async () => "test-access", fetch: withParents });
    const update = client.updateMedia;
    vi.spyOn(client, "updateMedia").mockImplementation((id, bytes) => {
      expect(table(pc).files[peer]).toBeDefined();
      return update(id, bytes);
    });
    const save = atomic.writeFileAtomic;
    const snapshots: string[] = [];
    const spy = vi.spyOn(atomic, "writeFileAtomic").mockImplementation((file, ...rest) => {
      if (file === pc.statePath) snapshots.push(read(pc, peer));
      save(file, ...rest);
    });
    try {
      await mirrorFor(pc, { client }).syncOnce();
      const checkpoint = spy.mock.calls.findIndex(([, text]) => String(text).includes(earlier.id));
      expect(snapshots[checkpoint]).toBe("old peer");
      expect(read(pc, peer)).toBe("new peer");
      expect(drive.records.get(table(pc).files[mine].driveId)?.bytes.toString()).toBe("new home");
    } finally {
      spy.mockRestore();
    }
  });
});
