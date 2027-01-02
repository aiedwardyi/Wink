import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { listDevices, recordDeviceLoad, writeDeviceRecord } from "./device-sync.ts";
import { decodeDrivePath } from "./drive-mirror.ts";
import { GoogleAccount, type GoogleSession } from "./google-account.ts";
import { GOOGLE_BINDING_FILE, GOOGLE_TABLE_FILE, createGoogleSync, googleSyncRoute, readGoogleBinding, type GoogleSync } from "./google-sync.ts";
import { ensureMemorySyncDevice, peerMemoryLanded, syncBotMemory, type MemorySyncLedger } from "./memory-sync.ts";
import { createPcLoadReceipts, PC_LOAD_STALE_MS } from "./pc-load.ts";
import { PhoneAccess } from "./phone-access.ts";
import { requestCredentials } from "./phone-auth.ts";
import { createPhoneRelay } from "./phone-relay/runtime.ts";
import { readIdentity, writeAccount } from "./phone-relay/store.ts";
import { FakeClock } from "./phone-relay/testing/fake-clock.ts";
import { enroll, rig, type Rig } from "./phone-relay/testing/harness.ts";
import { createSyncOperation, loadOrCreateSyncWorkspace, readSyncOperations, writeSyncOperation } from "./profile-sync.ts";
import { FakeDrive } from "./testing/fake-drive.ts";
import { THREAD_SYNC_V2_CUTOVER_FILE } from "./thread-sync-v2-gate.ts";

const CLIENT = { id: "client-id-test", secret: "client-secret-test" };
const A: GoogleSession = { refreshToken: "refresh-a", sub: "account-a", email: "a@example.com" };
const B: GoogleSession = { refreshToken: "refresh-b", sub: "account-b", email: "b@example.com" };
const tokenFetch: typeof fetch = async () => new Response(JSON.stringify({ access_token: "access", expires_in: 3600 }));

interface LocalBot { id: string; syncId: string; name: string; talked: boolean; memory: string; chats: string[]; published: boolean }
interface PC {
  name: string; dataDir: string; deviceId: string; writerId: string; account: GoogleAccount; sync: GoogleSync; ledger: MemorySyncLedger;
  bots: LocalBot[]; pictures: Record<string, string>; folder: string | null; workspaceId: string; sequence: number;
  activations: Array<string | null>; logs: string[]; hang: boolean; republishing: boolean; skew: number;
}

type Booting = Omit<PC, "sync"> & { sync?: GoogleSync };

let root: string;
let drives: Map<string, FakeDrive>;
let pcs: PC[];

const driveA = () => drives.get(A.sub)!;
const driveFiles = (drive: FakeDrive) => [...drive.records.values()].filter(({ file }) => file.appProperties?.ph).map(({ file, bytes }) => ({ path: decodeDrivePath(file.name)!, bytes: bytes.toString("utf8") }));
const drivePaths = (drive: FakeDrive) => driveFiles(drive).map((file) => file.path).sort();

function files(dir: string, prefix = ""): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? files(join(dir, entry.name), path) : [path];
  }).sort();
}

function bot(name: string, options: Partial<LocalBot> = {}): LocalBot {
  return { id: `local-${name}`, syncId: randomUUID(), name, talked: true, memory: `${name} remembers the case.\n`, chats: [`thread-${name}`], published: false, ...options };
}

function write(folder: string, path: string, text: string): void {
  const target = join(folder, ...path.split("/"));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
}

const workspace = (pc: Booting, item: LocalBot) => join(pc.dataDir, "bots", item.id);

/** What the engines write into the folder they are pointed at. */
function publish(pc: Booting): void {
  const folder = pc.folder;
  if (!folder) return;
  for (const item of pc.bots) {
    if (pc.sync?.held(item.id) && !item.talked) continue;
    if (!item.published) {
      writeSyncOperation(folder, createSyncOperation({
        operationId: randomUUID(), deviceId: pc.deviceId, sequence: pc.sequence++, recordedAt: 1_800_000_000_000,
        entity: "bot", entityId: item.syncId, changes: { name: item.name },
      }));
      item.published = true;
    }
    mkdirSync(workspace(pc, item), { recursive: true });
    if (item.memory && !existsSync(join(workspace(pc, item), "MEMORY.md"))) writeFileSync(join(workspace(pc, item), "MEMORY.md"), item.memory);
    syncBotMemory(folder, item.syncId, workspace(pc, item), pc.ledger);
    for (const thread of item.chats) {
      const dir = `threads-v2/${item.syncId}/${thread}/${pc.writerId}`;
      if (!existsSync(join(folder, ...dir.split("/"), "seg-1-1.json.gz"))) write(folder, `${dir}/seg-1-1.json.gz`, `${thread} rows`);
      write(folder, `${dir}/head.json`, JSON.stringify({ thread, cut: 1 }));
    }
  }
  for (const [name, text] of Object.entries(pc.pictures)) if (!existsSync(join(folder, "pictures", name))) write(folder, `pictures/${name}`, text);
  writeDeviceRecord(folder, { deviceId: pc.deviceId, name: pc.name, host: `${pc.name}.example.ts.net`, chatSync: 2 }, 1_800_000_000_000);
}

/** What the engines read back from the folder: peers' bots and their memory. */
function importPeers(pc: PC): void {
  const folder = pc.folder!;
  for (const op of readSyncOperations(folder).operations) {
    if (op.entity !== "bot" || op.deviceId === pc.deviceId || pc.bots.some((item) => item.syncId === op.entityId)) continue;
    pc.bots.push(bot(String(op.changes?.name), { id: `imported-${op.entityId}`, syncId: op.entityId, talked: false, memory: "", chats: [], published: true }));
  }
  for (const item of pc.bots) {
    mkdirSync(workspace(pc, item), { recursive: true });
    syncBotMemory(folder, item.syncId, workspace(pc, item), pc.ledger);
  }
}

function boot(pc: Booting, extra: Partial<Parameters<typeof createGoogleSync>[0]> = {}): GoogleSync {
  return createGoogleSync({
    dataDir: pc.dataDir,
    account: pc.account,
    folder: () => pc.folder,
    prepare: () => void ensureMemorySyncDevice(pc.ledger),
    ownIds: () => ({ profileDeviceId: pc.deviceId, writerId: pc.writerId, memoryDeviceId: pc.ledger.device! }),
    unusedBots: () => pc.bots.filter((item) => !item.talked).map((item) => item.id),
    activate: (mirror) => {
      pc.activations.push(existsSync(join(mirror, "workspace.json")) ? readFileSync(join(mirror, "workspace.json"), "utf8") : null);
      pc.folder = mirror;
      pc.workspaceId = loadOrCreateSyncWorkspace(mirror, pc.workspaceId);
      publish(pc);
      return pc.workspaceId;
    },
    republishing: () => pc.republishing,
    fetch: (input, init) => {
      if (pc.hang) return new Promise(() => {});
      const owner = pc.account.owner();
      return owner ? drives.get(owner.sub)!.fetch(input, init) : Promise.reject(new Error("signed out"));
    },
    log: (line) => void pc.logs.push(line),
    now: () => Date.now() + pc.skew,
    ...extra,
  });
}

function makePC(name: string, options: { bots?: LocalBot[]; pictures?: Record<string, string> } = {}): PC {
  const dataDir = join(root, name);
  mkdirSync(dataDir, { recursive: true });
  const base: Booting = {
    name, dataDir, deviceId: `device-${name}`, writerId: `writer-${name}`, ledger: { bots: {} }, bots: options.bots ?? [], pictures: options.pictures ?? {},
    folder: null, workspaceId: randomUUID(), sequence: 1, activations: [], logs: [], hang: false, republishing: false, skew: 0,
    account: new GoogleAccount(CLIENT, null, { fetch: tokenFetch, log: () => {} }),
  };
  const pc: PC = Object.assign(base, { sync: boot(base) });
  pcs.push(pc);
  return pc;
}

async function settle(pc: PC): Promise<void> {
  await pc.sync.kick();
  await pc.sync.idle();
}

const keepStart = (pc: PC) => writeFileSync(join(pc.dataDir, THREAD_SYNC_V2_CUTOVER_FILE), JSON.stringify({ version: 2, cutoverAt: 1 }));

async function startOn(pc: PC, session = A) {
  pc.account.setSession(session);
  const started = await pc.sync.start();
  await pc.sync.idle();
  return started;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "orbit-google-sync-"));
  drives = new Map([[A.sub, new FakeDrive()], [B.sub, new FakeDrive()]]);
  pcs = [];
});

afterEach(() => {
  for (const pc of pcs) {
    pc.sync.stop();
    if (pc.folder) expect(statSync(pc.folder).isDirectory()).toBe(true);
  }
  rmSync(root, { recursive: true, force: true });
});

describe("Google sync journeys", { timeout: 60_000 }, () => {
  it("grows rate-limit waits across passes and resets after a clean pass", async () => {
    const home = makePC("home");
    await startOn(home);
    await settle(home);
    const drive = driveA();
    const fetch = drive.fetch;
    let limited = true;
    const requests = vi.spyOn(drive, "fetch").mockImplementation((input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return limited && url.pathname === `/drive/v3/files/${drive.root().id}`
        ? Promise.resolve(new Response(null, { status: 429 })) : fetch(input, init);
    });
    const schedule = vi.spyOn(globalThis, "setTimeout");
    try {
      for (const wait of [1_000, 2_000, 4_000]) {
        await settle(home);
        expect(schedule.mock.calls.at(-1)?.[1]).toBe(wait);
      }
      limited = false;
      await settle(home);
      limited = true;
      await settle(home);
      expect(schedule.mock.calls.at(-1)?.[1]).toBe(1_000);
    } finally {
      requests.mockRestore();
      schedule.mockRestore();
    }
  });
  it("keeps a rate-limit wait when a kick lands mid-pass", async () => {
    const home = makePC("home");
    await startOn(home);
    await settle(home);
    const drive = driveA();
    const fetch = drive.fetch;
    const requests = vi.spyOn(drive, "fetch").mockImplementation((input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return url.pathname === `/drive/v3/files/${drive.root().id}` ? Promise.resolve(new Response(null, { status: 429 })) : fetch(input, init);
    });
    const schedule = vi.spyOn(globalThis, "setTimeout");
    try {
      const pass = home.sync.kick();
      void home.sync.kick();
      await pass;
      expect(schedule.mock.calls.at(-1)?.[1]).toBe(1_000);
    } finally {
      requests.mockRestore();
      schedule.mockRestore();
    }
  });
  it.each([{ ext: "notes", changes: { memoryNotes: false } }, { ext: "style", changes: { mascotStyle: "icon-36" } }])("counts a PC whose only published change is $ext", async ({ ext, changes }) => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    await startOn(home);
    const record = createSyncOperation({
      operationId: randomUUID(), deviceId: "notes-only-pc", sequence: 1, recordedAt: 1_800_000_000_001,
      entity: "bot", entityId: home.bots[0].syncId, changes,
    });
    write(home.folder!, `changes/000000000001-notes-only-pc-${record.operationId}.${ext}`, JSON.stringify(record));
    await settle(home);
    const work = makePC("work");
    keepStart(work);
    work.account.setSession(A);
    expect((await work.sync.read()).join).toEqual({ first: false, pcs: 2 });
  });

  it("counts a PC once when its only changes are manual model picks", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    await startOn(home);
    for (const sequence of [1, 2]) {
      writeSyncOperation(home.folder!, createSyncOperation({
        operationId: `${randomUUID()}.pick-${randomUUID().replaceAll("-", "")}`, deviceId: "desk-pc", sequence, recordedAt: Date.now(),
        entity: "bot", entityId: home.bots[0].syncId, changes: { model: "one" },
      }));
    }
    await settle(home);
    const laptop = makePC("laptop");
    keepStart(laptop);
    laptop.account.setSession(A);
    expect((await laptop.sync.read()).join).toEqual({ first: false, pcs: 2 });
  });

  it("counts a PC whose only published change is an empty section creation", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    await startOn(home);
    const work = makePC("work");
    await startOn(work);
    const createdAt = 1_800_000_000_001;
    const operationId = randomUUID();
    writeSyncOperation(work.folder!, createSyncOperation({
      operationId, deviceId: work.deviceId, sequence: work.sequence++, recordedAt: createdAt,
      entity: "section", entityId: randomUUID(), changes: { name: "Research", createdAt },
    }));
    await settle(work);
    expect(drivePaths(driveA()).filter((path) => path.startsWith("changes/"))).toEqual([
      expect.stringMatching(/^changes\/000000000001-device-home-[0-9a-f-]+\.json$/),
      `changes/000000000001-device-work-${operationId}.section-created-${createdAt}.json`,
    ]);

    const laptop = makePC("laptop");
    keepStart(laptop);
    laptop.account.setSession(A);
    expect((await laptop.sync.read()).join).toEqual({ first: false, pcs: 2 });
  });

  it("journey 1: weeks of local data reach Drive and a fresh second PC gets it all", async () => {
    const home = makePC("home", { bots: [bot("Counsel"), bot("Clerk")], pictures: { "scan.png": "scan bytes" } });
    home.account.setSession(A);
    expect(await home.sync.read()).toMatchObject({ state: "ready", email: A.email, boundEmail: null, join: { first: true, pcs: 0 } });
    expect((await home.sync.start()).body.state).toBe("joining");
    await home.sync.idle();
    expect(home.sync.status()).toMatchObject({ state: "up-to-date", boundEmail: A.email, progress: null });
    expect(drivePaths(driveA())).toEqual(files(home.folder!));

    const work = makePC("work");
    work.account.setSession(A);
    expect((await work.sync.read()).state).toBe("joining");
    await work.sync.idle();
    importPeers(work);
    expect(work.workspaceId).toBe(home.workspaceId);
    expect(work.bots.map((item) => item.name).sort()).toEqual(["Clerk", "Counsel"]);
    for (const item of work.bots) expect(readFileSync(join(workspace(work, item), "MEMORY.md"), "utf8")).toBe(`${item.name} remembers the case.\n`);
    for (const path of files(home.folder!).filter((path) => path.startsWith("threads-v2/") || path.startsWith("pictures/"))) {
      expect(readFileSync(join(work.folder!, ...path.split("/")), "utf8")).toBe(readFileSync(join(home.folder!, ...path.split("/")), "utf8"));
    }
  });

  it("journey 2: a fresh PC joins mid-upload, keeps the workspace and holds its unused first bot", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    await startOn(home);
    home.bots.push(bot("Paralegal"));
    publish(home);

    const work = makePC("work", { bots: [bot("Starter", { talked: false })] });
    await startOn(work);
    expect(work.activations).toHaveLength(1);
    expect(JSON.parse(work.activations[0]!).workspaceId).toBe(home.workspaceId);
    expect(work.workspaceId).toBe(home.workspaceId);
    expect(work.sync.held("local-Starter")).toBe(true);

    await settle(home);
    await settle(work);
    importPeers(work);
    const names = () => readSyncOperations(work.folder!).operations.filter((op) => op.entity === "bot").map((op) => String(op.changes?.name)).sort();
    expect(names()).toEqual(["Counsel", "Paralegal"]);
    expect(drivePaths(driveA()).filter((path) => path.startsWith("changes/"))).toHaveLength(2);

    work.bots.find((item) => item.name === "Starter")!.talked = true;
    publish(work);
    await settle(work);
    await settle(home);
    expect(readSyncOperations(home.folder!).operations.filter((op) => op.entity === "bot").map((op) => String(op.changes?.name)).sort()).toEqual(["Counsel", "Paralegal", "Starter"]);
  });

  it("says Google Drive is full, keeps downloading, backs off uploads, then catches up", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    await startOn(home);
    const work = makePC("work");
    await startOn(work);
    work.pictures["from-work.png"] = "work picture";
    publish(work);
    await settle(work);

    driveA().full = true;
    const attempts = () => driveA().calls.filter((call) => call.url.pathname.startsWith("/upload/")).length;
    home.pictures["late.png"] = "late picture";
    publish(home);
    await settle(home);
    expect(home.sync.status()).toMatchObject({ state: "drive-full", progress: null });
    expect(readFileSync(join(home.folder!, "pictures", "from-work.png"), "utf8")).toBe("work picture");
    expect(drivePaths(driveA())).not.toContain("pictures/late.png");

    const tried = attempts();
    await settle(home);
    expect(attempts()).toBe(tried);
    home.skew = 5 * 60_000;
    await settle(home);
    expect(attempts()).toBe(tried + 1);
    home.skew = 14 * 60_000;
    await settle(home);
    expect(attempts()).toBe(tried + 1);
    expect(home.sync.status().state).toBe("drive-full");

    driveA().full = false;
    home.skew = 15 * 60_000;
    await settle(home);
    expect(home.sync.status().state).toBe("up-to-date");
    expect(drivePaths(driveA())).toContain("pictures/late.png");
  });

  it("names no sync time before the first full transfer", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    driveA().full = true;
    await startOn(home);
    await settle(home);
    expect(home.sync.status()).toMatchObject({ state: "drive-full", lastSyncAt: null });

    driveA().full = false;
    home.skew = 5 * 60_000;
    home.republishing = true;
    await settle(home);
    expect(home.sync.status()).toMatchObject({ state: "syncing", lastSyncAt: null });

    home.republishing = false;
    await settle(home);
    expect(home.sync.status()).toMatchObject({ state: "up-to-date", lastSyncAt: expect.any(Number) });
  });

  it("stays syncing until the engines finish republishing into the mirror", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    home.republishing = true;
    await startOn(home);
    expect(home.sync.status().state).toBe("syncing");

    home.pictures["late.png"] = "late bytes";
    publish(home);
    home.republishing = false;
    await settle(home);
    expect(home.sync.status().state).toBe("up-to-date");
    expect(drivePaths(driveA())).toContain("pictures/late.png");
  });

  it("holds syncing when republish ends after the scan and uploads the late file within one second", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    await startOn(home);
    // Without a change token the pass lists Drive, scans the mirror, then reads the changes made meanwhile.
    const { changeToken: _token, ...table } = JSON.parse(readFileSync(join(home.dataDir, GOOGLE_TABLE_FILE), "utf8"));
    writeFileSync(join(home.dataDir, GOOGLE_TABLE_FILE), JSON.stringify(table));
    const fetchDrive = driveA().fetch;
    const timers = vi.spyOn(globalThis, "setTimeout");
    let finishUpload!: () => void;
    const uploaded = new Promise<void>((done) => { finishUpload = done; });
    let scans = 0;
    driveA().fetch = async (input, init) => {
      const request = new Request(input, init);
      const response = await fetchDrive(input, init);
      if (drivePaths(driveA()).includes("pictures/after-scan.png")) finishUpload();
      if (new URL(request.url).pathname === "/drive/v3/changes" && ++scans === 1) {
        write(home.folder!, "pictures/after-scan.png", "late bytes");
        home.republishing = false;
      }
      return response;
    };
    try {
      home.republishing = true;
      await home.sync.kick();
      expect(home.republishing).toBe(false);
      expect(drivePaths(driveA())).not.toContain("pictures/after-scan.png");
      expect(home.sync.status().state).toBe("syncing");
      expect(timers.mock.calls.some(([, ms]) => ms === 1_000)).toBe(true);
      await uploaded;
      await home.sync.idle();
      expect(drivePaths(driveA())).toContain("pictures/after-scan.png");
      expect(home.sync.status().state).toBe("up-to-date");
    } finally {
      driveA().fetch = fetchDrive;
      timers.mockRestore();
    }
  });

  it("keeps a PC online while a day-stale mirror catches up, and an off PC offline", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    const work = makePC("work");
    const laptop = makePC("laptop");
    for (const pc of [home, work, laptop]) await startOn(pc);
    laptop.sync.stop();
    const day = 1_800_000_000_000 + 24 * 3_600_000;
    writeDeviceRecord(home.folder!, { deviceId: home.deviceId, name: home.name, host: "home.example.ts.net", chatSync: 2 }, day);
    await settle(home);

    let reached!: () => void;
    const reaching = new Promise<void>((done) => { reached = done; });
    let release!: () => void;
    const held = new Promise<void>((done) => { release = done; });
    driveA().onDownload = (file) => {
      if (decodeDrivePath(file.name) !== `devices/${home.deviceId}.json`) return;
      reached();
      return held;
    };
    laptop.sync = boot(laptop);
    const offline = () => Object.fromEntries(listDevices(laptop.folder!, laptop.deviceId, day + 60_000, undefined, laptop.sync.deviceKnown).map((item) => [item.deviceId, item.offline]));
    expect(offline()).toMatchObject({ [home.deviceId]: false, [work.deviceId]: false });
    laptop.sync.resume();
    await reaching;
    expect(offline()).toMatchObject({ [home.deviceId]: false, [work.deviceId]: true });
    release();
    await laptop.sync.idle();
    expect(offline()).toMatchObject({ [home.deviceId]: false, [work.deviceId]: true });
    expect(laptop.sync.status().state).toBe("up-to-date");
  });

  it("keeps syncing when another PC rewrites a file mid-download, and takes the new copy next pass", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    const work = makePC("work");
    await startOn(home);
    await startOn(work);
    work.sync.stop();
    const path = `devices/${home.deviceId}.json`;
    writeDeviceRecord(home.folder!, { deviceId: home.deviceId, name: "Home", host: "home.example.ts.net", chatSync: 2 }, 1_800_000_000_000);
    await settle(home);
    const id = [...driveA().records.values()].find(({ file }) => decodeDrivePath(file.name) === path)!.file.id;
    let rewritten = false;
    work.sync = boot(work, {
      fetch: (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (!rewritten && url.pathname.endsWith(`/files/${id}`) && url.searchParams.get("alt") === "media") {
          rewritten = true;
          writeDeviceRecord(home.folder!, { deviceId: home.deviceId, name: "Home renamed", host: "home.example.ts.net", chatSync: 2 }, 1_800_000_060_000);
          driveA().edit(id, readFileSync(join(home.folder!, path)));
        }
        return driveA().fetch(input, init);
      },
    });
    work.sync.resume();
    await work.sync.idle();
    expect(rewritten).toBe(true);
    expect(work.sync.status().state).toBe("syncing");
    expect(work.logs.filter((line) => line.startsWith("[google-sync] pass stopped"))).toEqual([]);
    await settle(work);
    expect(JSON.parse(readFileSync(join(work.folder!, path), "utf8")).name).toBe("Home renamed");
    expect(work.sync.status().state).toBe("up-to-date");
  });

  it("carries each new CPU and memory sample from one PC to the other", async () => {
    const home = makePC("home");
    const work = makePC("work");
    await startOn(home);
    await startOn(work);
    const receipt = createPcLoadReceipts(work.dataDir);
    work.sync.stop();
    work.sync = boot(work, { device: (path) => recordDeviceLoad(path, receipt, Date.now()) });
    work.sync.resume();
    const at = Date.now() + 600_000;
    const sample = { cpu: 42, memUsed: 8 * 1024 ** 3, memTotal: 32 * 1024 ** 3, at, session: "0123456789abcdef", seq: 100 };
    const seen = (now: number) => listDevices(work.folder!, work.deviceId, now, undefined, undefined, receipt).find((item) => item.deviceId === home.deviceId)?.load;
    for (const load of [sample, { ...sample, cpu: 7, memUsed: 12 * 1024 ** 3, at: at + 30_000, seq: 101 }]) {
      writeDeviceRecord(home.folder!, { deviceId: home.deviceId, name: home.name, host: "home.example.ts.net", chatSync: 2, load }, load.at);
      await settle(home);
      await settle(work);
      expect(seen(Date.now())).toMatchObject(load);
      expect(seen(Date.now() + PC_LOAD_STALE_MS)).toBeUndefined();
    }
  });

  it("lets a send go once its download fails and brings the file on the next pass", async () => {
    const home = makePC("home", { bots: [bot("Counsel", { chats: ["thread-open"] })] });
    const laptop = makePC("laptop");
    await startOn(home);
    await startOn(laptop);
    laptop.sync.stop();
    const head = `threads-v2/${home.bots[0].syncId}/thread-open/${home.writerId}/head.json`;
    const picture = "pictures/later.png";
    write(home.folder!, head, "updated");
    write(home.folder!, picture, "png");
    await settle(home);

    let reached!: () => void, release!: () => void;
    const later = new Promise<void>(done => { reached = done; });
    const held = new Promise<void>(done => { release = done; });
    driveA().onDownload = file => {
      if (decodeDrivePath(file.name) !== picture) return;
      reached();
      return held;
    };
    let tries = 0, ready = false;
    laptop.sync = boot(laptop, { fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const file = driveA().records.get(url.pathname.split("/").at(-1)!)?.file;
      if (url.searchParams.get("alt") === "media" && file && decodeDrivePath(file.name) === head && ++tries === 1) {
        void laptop.sync.fetchChat("thread-open")?.then(() => { ready = true; });
        return Promise.resolve(new Response(null, { status: 503 }));
      }
      return driveA().fetch(input, init);
    } });
    laptop.sync.resume();
    try {
      await later;
      expect(tries).toBe(1);
      expect(ready).toBe(true);
      expect(laptop.sync.catchingUp("thread-open")).toBe(false);
    } finally {
      release();
      await laptop.sync.idle();
    }
    await settle(laptop);
    expect(tries).toBe(2);
    expect(ready).toBe(true);
    expect(readFileSync(join(laptop.folder!, head), "utf8")).toBe("updated");
  });

  it("lets the chat use its local copy while the first listing is unanswered", async () => {
    const laptop = makePC("laptop");
    await startOn(laptop);
    laptop.sync.stop();
    let release!: () => void;
    const listing = new Promise<void>(resolve => { release = resolve; });
    laptop.sync = boot(laptop, { fetch: async (input, init) => {
      await listing;
      return driveA().fetch(input, init);
    } });
    laptop.sync.resume();
    try {
      expect(laptop.sync.fetchChat("thread-open")).toBeUndefined();
    } finally {
      release();
      await laptop.sync.idle();
    }
  });

  it("does not hold or announce a send while Drive has not answered", async () => {
    const laptop = makePC("laptop");
    await startOn(laptop);
    laptop.sync.stop();
    const catchingUp = vi.fn();
    laptop.sync = boot(laptop, { catchingUp, fetch: () => Promise.resolve(new Response(null, { status: 503 })) });
    laptop.sync.resume();
    const poll = laptop.sync.fetchChat("thread-other", undefined, true);
    expect(poll).toBeDefined();
    expect(laptop.sync.fetchChat("thread-open")).toBeUndefined();
    await laptop.sync.idle();
    await poll;
    expect(laptop.sync.catchingUp("thread-open")).toBeNull();
    expect(laptop.sync.fetchChat("thread-open")).toBeUndefined();
    expect(catchingUp).not.toHaveBeenCalled();
  });

  it("lets a waiting send go when the listed file will not download", async () => {
    const home = makePC("home", { bots: [bot("Counsel", { chats: ["thread-open"] })] });
    const laptop = makePC("laptop");
    await startOn(home);
    await startOn(laptop);
    laptop.sync.stop();
    const head = `threads-v2/${home.bots[0].syncId}/thread-open/${home.writerId}/head.json`;
    write(home.folder!, head, JSON.stringify({ thread: "thread-open", cut: 2 }));
    await settle(home);
    const id = [...driveA().records.values()].find(({ file }) => decodeDrivePath(file.name) === head)!.file.id;
    let reached!: () => void;
    const reaching = new Promise<void>((done) => { reached = done; });
    let release!: () => void;
    const held = new Promise<void>((done) => { release = done; });
    const catchingUp = vi.fn();
    laptop.sync = boot(laptop, { catchingUp, fetch: async (input, init) => {
      const { pathname, searchParams } = new URL(new Request(input, init).url);
      if (!pathname.endsWith(`/${id}`) || searchParams.get("alt") !== "media") return driveA().fetch(input, init);
      reached();
      await held;
      return new Response(null, { status: 403 });
    } });
    laptop.sync.resume();
    await reaching;
    const send = laptop.sync.fetchChat("thread-open");
    expect(send).toBeDefined();
    expect(catchingUp.mock.calls).toEqual([["thread-open"]]);
    release();
    await laptop.sync.idle();
    await send;
    expect(laptop.sync.fetchChat("thread-open")).toBeUndefined();
  });

  it("says only the chat still pulling what a day away missed is catching up", async () => {
    const home = makePC("home", { bots: [bot("Counsel", { chats: ["thread-open", "thread-other"] })] });
    const laptop = makePC("laptop");
    await startOn(home);
    await startOn(laptop);
    laptop.sync.stop();
    const head = `threads-v2/${home.bots[0].syncId}/thread-open/${home.writerId}/head.json`;
    write(home.folder!, head, JSON.stringify({ thread: "thread-open", cut: 2 }));
    await settle(home);

    let reached!: () => void;
    const reaching = new Promise<void>((done) => { reached = done; });
    let release!: () => void;
    const held = new Promise<void>((done) => { release = done; });
    driveA().onDownload = (file) => {
      if (decodeDrivePath(file.name) !== head) return;
      reached();
      return held;
    };
    const pulls: Array<() => void> = [];
    laptop.sync = boot(laptop, { pull: () => new Promise<void>((done) => void pulls.push(done)) });
    expect(laptop.sync.catchingUp("thread-open")).toBeNull();
    laptop.sync.resume();
    await reaching;
    const iterate = Set.prototype[Symbol.iterator];
    let scans = 0;
    const reads = vi.spyOn(Set.prototype, Symbol.iterator).mockImplementation(function (this: Set<unknown>) {
      if (this.has(head)) scans++;
      return iterate.call(this);
    });
    try {
      expect(laptop.sync.catchingUp("thread-open")).toBe(true);
      expect(laptop.sync.catchingUp("thread-other")).toBe(false);
      expect(laptop.sync.fetchChat("thread-open")).toBeDefined();
      expect(laptop.sync.fetchChat("thread-other")).toBeUndefined();
      const first = laptop.sync.fetchChat("thread-new", home.bots[0].syncId);
      expect(first).toBeDefined();
      expect.soft(laptop.sync.catchingUp("thread-new")).toBe(true);
      expect(scans).toBe(0);
    } finally {
      reads.mockRestore();
      release();
    }
    await vi.waitFor(() => expect(pulls).toHaveLength(1));
    expect(laptop.sync.catchingUp("thread-open")).toBe(true);
    pulls[0]();
    await laptop.sync.idle();
    await vi.waitFor(() => expect(laptop.sync.catchingUp("thread-open")).toBe(false));
    expect(laptop.sync.catchingUp("thread-new")).toBe(false);

    laptop.sync.resume();
    await laptop.sync.idle();
    expect(laptop.sync.catchingUp("thread-open")).toBe(false);
    expect(laptop.sync.status().state).toBe("up-to-date");
  });

  it.each([["the open chat", "thread-open"], ["another chat", null]])("reads %s once its own files are down when another PC handed messages on, before the rest of the download", async (_, open) => {
    const home = makePC("home", { bots: [bot("Counsel", { chats: ["thread-open"] })] });
    const laptop = makePC("laptop");
    await startOn(home);
    await startOn(laptop);
    laptop.sync.stop();
    const dir = `threads-v2/${home.bots[0].syncId}/thread-open/${home.writerId}`;
    const own = [`${dir}/from-writer-gone-1-2.json.gz`, `${dir}/from-writer-gone-3-4.json.gz`, `${dir}/head.json`];
    for (const path of own) write(home.folder!, path, `new ${path}`);
    write(home.folder!, "pictures/other.png", "png");
    await settle(home);

    let reached!: () => void;
    const reaching = new Promise<void>((done) => { reached = done; });
    let release!: () => void;
    const held = new Promise<void>((done) => { release = done; });
    driveA().onDownload = (file) => {
      if (decodeDrivePath(file.name) !== "pictures/other.png") return;
      reached();
      return held;
    };
    const down: number[] = [];
    laptop.sync = boot(laptop, { openThread: () => open, pull: async (threadId) => {
      expect(threadId).toBe("thread-open");
      down.push(own.filter((path) => existsSync(join(laptop.folder!, ...path.split("/"))) && readFileSync(join(laptop.folder!, ...path.split("/")), "utf8") === `new ${path}`).length);
    } });
    laptop.sync.resume();
    await reaching;
    try {
      expect(down).toEqual([own.length]);
      expect(laptop.sync.catchingUp("thread-open")).toBe(false);
    } finally { release(); }
    await laptop.sync.idle();
    expect(down).toHaveLength(1);
  });

  it("runs one more pass for a reply that settles mid-pass, however many kicks land, then keeps the 30 s pace", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    await startOn(home);
    home.sync.stop();
    let passes = 0;
    home.sync = boot(home, { prepare: () => { passes++; ensureMemorySyncDevice(home.ledger); } });
    // A full listing reads the changes made meanwhile after its scan, so the reply below lands after this pass looked.
    const { changeToken: _token, ...table } = JSON.parse(readFileSync(join(home.dataDir, GOOGLE_TABLE_FILE), "utf8"));
    writeFileSync(join(home.dataDir, GOOGLE_TABLE_FILE), JSON.stringify(table));
    const fetchDrive = driveA().fetch;
    let reached!: () => void;
    const reaching = new Promise<void>((done) => { reached = done; });
    let release!: () => void;
    const held = new Promise<void>((done) => { release = done; });
    let first = true;
    driveA().fetch = async (input, init) => {
      if (first && new URL(new Request(input, init).url).pathname === "/drive/v3/changes") {
        first = false;
        reached();
        await held;
      }
      return fetchDrive(input, init);
    };
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      const pass = home.sync.kick();
      await reaching;
      const head = `threads-v2/${home.bots[0].syncId}/thread-Counsel/${home.writerId}/head.json`;
      const reply = JSON.stringify({ thread: "thread-Counsel", cut: 2 });
      write(home.folder!, head, reply);
      for (let kick = 0; kick < 10; kick++) void home.sync.kick();
      release();
      await pass;
      await home.sync.idle();
      expect(driveFiles(driveA()).find((file) => file.path === head)?.bytes).toBe(reply);
      // Pass 1 is the held one, pass 2 runs once for all ten kicks and uploads the reply, pass 3 follows any pass that moved files.
      expect(passes).toBe(3);
      expect(timers.mock.calls.at(-1)?.[1]).toBe(30_000);
    } finally {
      driveA().fetch = fetchDrive;
      timers.mockRestore();
    }
  });

  it("applies a downloaded peer memory snapshot to an idle bot at once and leaves a bot mid-turn for its settle", async () => {
    const home = makePC("home", { bots: [bot("Counsel"), bot("Clerk")] });
    await startOn(home);
    const work = makePC("work");
    await startOn(work);
    importPeers(work);
    work.sync.stop();
    const local = (name: string) => work.bots.find((item) => item.name === name)!;
    const busy = new Set([local("Clerk").id]);
    const botMap = Object.fromEntries(work.bots.map((item) => [item.id, item.syncId]));
    const apply = (botId: string) => {
      const item = work.bots.find((entry) => entry.id === botId)!;
      syncBotMemory(work.folder!, item.syncId, workspace(work, item), work.ledger);
    };
    work.sync = boot(work, { memory: (botSyncId) => peerMemoryLanded(botSyncId, botMap, (botId) => busy.has(botId), apply) });
    for (const item of home.bots) {
      writeFileSync(join(workspace(home, item), "MEMORY.md"), `${item.name} learned the verdict.\n`);
      syncBotMemory(home.folder!, item.syncId, workspace(home, item), home.ledger);
    }
    await settle(home);
    await settle(work);
    const memory = (name: string) => readFileSync(join(workspace(work, local(name)), "MEMORY.md"), "utf8");
    expect(memory("Counsel")).toBe("Counsel learned the verdict.\n");
    expect(memory("Clerk")).toBe("Clerk remembers the case.\n");
    busy.clear();
    apply(local("Clerk").id);
    expect(memory("Clerk")).toBe("Clerk learned the verdict.\n");
  });

  it("counts each picture as it lands, before the next table save", async () => {
    const count = 150;
    const pictures = Object.fromEntries(Array.from({ length: count }, (_, i) => [`사진-${i}.png`, `bytes-${i}`]));
    const home = makePC("home", { pictures });
    await startOn(home);
    await settle(home);
    const work = makePC("work");
    work.sync.stop();
    const counts: number[] = [];
    const saved = new Set<number>();
    work.sync = boot(work, { picture: () => {
      counts.push(work.sync.status().progress!.done);
      saved.add(statSync(join(work.dataDir, GOOGLE_TABLE_FILE)).ino);
    } });
    await startOn(work);
    await settle(work);
    expect(saved.size).toBe(1);
    const total = drivePaths(driveA()).length;
    expect(counts).toEqual(Array.from({ length: count }, (_, i) => total - count + i + 1));
  });

  it("says which picture a pass just downloaded", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    const laptop = makePC("laptop");
    await startOn(home);
    await startOn(laptop);
    laptop.sync.stop();
    write(home.folder!, "pictures/late.png", "late bytes");
    await settle(home);
    const landed: string[] = [];
    laptop.sync = boot(laptop, { picture: (name) => void landed.push(name) });
    laptop.sync.resume();
    await settle(laptop);
    expect(landed).toEqual(["late.png"]);
  });

  it("keeps initial join chat priority through activation until the ready pass finishes", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    await startOn(home);
    const work = makePC("work");
    work.sync.stop();
    let reached!: () => void;
    const reaching = new Promise<void>((done) => { reached = done; });
    let release!: () => void;
    const held = new Promise<void>((done) => { release = done; });
    const priorities: string[] = [];
    let paused = false;
    work.sync = boot(work, {
      openThread: () => {
        const binding = readGoogleBinding(work.dataDir);
        if (binding.kind === "ok") priorities.push(binding.binding.phase);
        return "thread-Counsel";
      },
      fetch: async (input, init) => {
        if (work.activations.length && !paused) {
          paused = true;
          reached();
          await held;
        }
        return driveA().fetch(input, init);
      },
    });
    work.account.setSession(A);
    await work.sync.start();
    await reaching;
    try {
      expect(readGoogleBinding(work.dataDir)).toMatchObject({ kind: "ok", binding: { phase: "ready" } });
      expect(priorities).toContain("joining");
    } finally {
      release();
      await work.sync.idle();
    }
    expect(priorities).toContain("ready");
    const calls = priorities.length;
    await settle(work);
    expect(priorities).toHaveLength(calls);
    expect(work.sync.catchingUp("thread-Counsel")).toBe(false);
  });

  /** Boots a PC whose downloads of the paths `hold` matches wait for release(). */
  function holdDownloads(pc: PC, hold: (path: string) => boolean) {
    let release!: () => void;
    const held = new Promise<void>((done) => { release = done; });
    const seen: string[] = [];
    pc.sync.stop();
    pc.sync = boot(pc, {
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const record = driveA().records.get(url.pathname.split("/").at(-1)!);
        const path = record && decodeDrivePath(record.file.name);
        if (path && url.searchParams.get("alt") === "media" && hold(path)) {
          seen.push(path);
          await held;
        }
        return driveA().fetch(input, init);
      },
    });
    return { release, seen };
  }

  it("a joining PC imports the home PC's bots before its pictures finish", async () => {
    const home = makePC("home", { bots: [bot("Counsel")], pictures: { "scan.png": "scan bytes" } });
    await startOn(home);
    const work = makePC("work");
    keepStart(work);
    const gate = holdDownloads(work, (path) => path.startsWith("pictures/"));
    work.account.setSession(A);
    expect((await work.sync.start()).body.progress).toBeNull();
    try {
      await vi.waitFor(() => expect(work.activations).toHaveLength(1), { timeout: 5_000 });
      importPeers(work);
      expect(work.bots.map((item) => item.name)).toContain("Counsel");
      await vi.waitFor(() => expect(gate.seen).toContain("pictures/scan.png"), { timeout: 5_000 });
      expect(existsSync(join(work.folder!, "pictures", "scan.png"))).toBe(false);
    } finally {
      gate.release();
    }
    await settle(work);
    expect(readFileSync(join(work.folder!, "pictures", "scan.png"), "utf8")).toBe("scan bytes");
    write(home.folder!, "pictures/later.png", "later bytes");
    await settle(home);
    await settle(work);
    expect(readFileSync(join(work.folder!, "pictures", "later.png"), "utf8")).toBe("later bytes");
    expect(work.activations).toHaveLength(1);
  });

  it("a joining PC lists the home PC as soon as its device record lands, before pictures finish", async () => {
    const home = makePC("home", { bots: [bot("Counsel")], pictures: { "scan.png": "scan bytes" } });
    await startOn(home);
    const work = makePC("work");
    keepStart(work);
    // Memory keeps the join open; pictures never come in it.
    const gate = holdDownloads(work, (path) => path.startsWith("memory-v2/") || path.startsWith("pictures/"));
    work.account.setSession(A);
    await work.sync.start();
    try {
      await vi.waitFor(() => expect(gate.seen.some((path) => path.startsWith("memory-v2/"))).toBe(true), { timeout: 5_000 });
      expect(work.sync.status().state).toBe("joining");
      expect(work.folder).toBeNull();
      expect(listDevices(work.sync.joinMirror()!, work.deviceId, Date.now()).map((device) => device.name)).toEqual(["home"]);
      expect(gate.seen.some((path) => path.startsWith("pictures/"))).toBe(false);
    } finally {
      gate.release();
    }
    await settle(work);
    expect(work.sync.joinMirror()).toBeNull();
  });

  it("never says a chat is catching up when signed out or in folder mode", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    await startOn(home);
    home.account.setSession(null);
    home.sync.resume();
    expect(home.sync.catchingUp("thread-Counsel")).toBe(false);

    const folder = makePC("folder");
    folder.folder = join(root, "drive-folder");
    mkdirSync(folder.folder);
    folder.account.setSession(A);
    folder.sync.resume();
    expect(folder.sync.catchingUp("thread-Counsel")).toBe(false);
  });

  it("publishes an unused bot on the first PC of an account", async () => {
    const home = makePC("home", { bots: [bot("Starter", { talked: false })] });
    await startOn(home);
    expect(home.sync.held("local-Starter")).toBe(false);
    expect(drivePaths(driveA()).filter((path) => path.startsWith("changes/"))).toHaveLength(1);
  });

  it("signals peers once after a pass that uploaded, and a poked peer pulls the reply in one coalesced pass", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    const work = makePC("work");
    await startOn(home);
    await startOn(work);
    const signals = { home: 0, work: 0 };
    let workPasses = 0;
    home.sync.stop();
    work.sync.stop();
    home.sync = boot(home, { uploaded: () => { signals.home++; for (let poke = 0; poke < 5; poke++) work.sync.poked(); } });
    work.sync = boot(work, { uploaded: () => { signals.work++; home.sync.poked(); }, prepare: () => { workPasses++; ensureMemorySyncDevice(work.ledger); } });
    await settle(home);
    await settle(work);
    signals.home = signals.work = workPasses = 0;

    const head = `threads-v2/${home.bots[0].syncId}/thread-Counsel/${home.writerId}/head.json`;
    const reply = JSON.stringify({ thread: "thread-Counsel", cut: 2 });
    write(home.folder!, head, reply);
    await settle(home);
    await work.sync.idle();
    expect(readFileSync(join(work.folder!, ...head.split("/")), "utf8")).toBe(reply);
    expect(signals).toEqual({ home: 1, work: 0 });
    // One pass downloads for all five pokes, one more follows any pass that moved files.
    expect(workPasses).toBe(2);
  });

  it("leaves a rate-limit wait standing when poked", async () => {
    const home = makePC("home");
    await startOn(home);
    await settle(home);
    const drive = driveA();
    const fetch = drive.fetch;
    const requests = vi.spyOn(drive, "fetch").mockImplementation((input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return url.pathname === `/drive/v3/files/${drive.root().id}` ? Promise.resolve(new Response(null, { status: 429 })) : fetch(input, init);
    });
    const schedule = vi.spyOn(globalThis, "setTimeout");
    try {
      await settle(home);
      const sent = requests.mock.calls.length;
      const timers = schedule.mock.calls.length;
      home.sync.poked();
      await home.sync.idle();
      expect(requests.mock.calls.length).toBe(sent);
      expect(schedule.mock.calls.length).toBe(timers);
    } finally {
      requests.mockRestore();
      schedule.mockRestore();
    }
  });

  it("a poke on a PC signed in to another account reads nothing from either Drive", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    await startOn(home);
    home.account.setSession(B);
    const calls = driveA().calls.length;
    home.sync.poked();
    await home.sync.idle();
    expect(drives.get(B.sub)!.calls).toEqual([]);
    expect(driveA().calls.length).toBe(calls);
  });

  it("journey 3: two PCs with weeks of data end with both sets, no duplicates, nothing overwritten", async () => {
    const home = makePC("home", { bots: [bot("Counsel"), bot("Clerk")], pictures: { "home.png": "home" } });
    const work = makePC("work", { bots: [bot("Research")], pictures: { "work.png": "work" } });
    await startOn(home);
    const homeMemory = driveFiles(driveA()).filter((file) => file.path.startsWith("memory-v2/"));
    await startOn(work);
    expect(work.workspaceId).toBe(home.workspaceId);
    for (let round = 0; round < 2; round++) {
      for (const pc of [home, work]) {
        importPeers(pc);
        publish(pc);
        await settle(pc);
      }
    }
    expect(files(home.folder!)).toEqual(files(work.folder!));
    expect(drivePaths(driveA())).toEqual(files(home.folder!));
    expect(new Set(drivePaths(driveA())).size).toBe(drivePaths(driveA()).length);
    for (const pc of [home, work]) expect(pc.bots.map((item) => item.name).sort()).toEqual(["Clerk", "Counsel", "Research"]);
    for (const pc of [home, work]) for (const item of pc.bots) expect(readFileSync(join(workspace(pc, item), "MEMORY.md"), "utf8")).toBe(`${item.name} remembers the case.\n`);
    expect(driveFiles(driveA()).filter((file) => homeMemory.some((old) => old.path === file.path))).toEqual(homeMemory);
  });

  it("journey 4: a PC bound to A refuses B and uploads nothing to it", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    await startOn(home);
    const before = driveFiles(driveA());
    const mirror = files(home.folder!);
    home.account.setSession(B);
    expect(await home.sync.read()).toMatchObject({ state: "other-account", email: B.email, boundEmail: A.email, join: null });
    expect((await home.sync.start()).status).toBe(409);
    await settle(home);
    expect(drives.get(B.sub)!.records.size).toBe(0);
    expect(drives.get(B.sub)!.calls).toEqual([]);
    expect(driveFiles(driveA())).toEqual(before);
    expect(files(home.folder!)).toEqual(mirror);
    expect(readGoogleBinding(home.dataDir)).toMatchObject({ kind: "ok", binding: { owner: { sub: A.sub }, emailHint: A.email, phase: "ready" } });
  });

  it("signs out without touching the mirror and resumes the same account with no re-upload", async () => {
    const home = makePC("home", { bots: [bot("Counsel")], pictures: { "old.png": "old" } });
    await startOn(home);
    const uploads = driveA().uploads.length;
    home.account.setSession(null);
    expect(home.sync.status()).toMatchObject({ state: "signed-out", email: null, boundEmail: A.email });
    const calls = driveA().calls.length;
    home.pictures["new.png"] = "new";
    publish(home);
    await settle(home);
    expect(driveA().calls.length).toBe(calls);
    expect(existsSync(join(home.folder!, "pictures", "old.png"))).toBe(true);

    home.account.setSession(A);
    await home.sync.idle();
    expect(driveA().uploads.slice(uploads).map((upload) => decodeDrivePath(upload.name) ?? upload.id)).toEqual(["pictures/new.png"]);
    expect(home.sync.status().state).toBe("up-to-date");
  });
});

describe("Google sync binding", () => {
  it("resumes the join after a crash between the binding write and the first pass", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    home.account.setSession(A);
    await home.sync.read();
    home.hang = true;
    expect((await home.sync.start()).body.state).toBe("joining");
    expect(readGoogleBinding(home.dataDir)).toMatchObject({ kind: "ok", binding: { phase: "joining", rootId: null } });
    home.sync.stop();
    home.hang = false;
    home.sync = boot(home);
    expect(home.sync.status().state).toBe("joining");
    expect(home.activations).toEqual([]);
    expect(driveA().records.size).toBe(0);
    home.sync.resume();
    await home.sync.idle();
    expect(home.activations).toHaveLength(1);
    expect(home.sync.status().state).toBe("up-to-date");
    expect(readGoogleBinding(home.dataDir)).toMatchObject({ kind: "ok", binding: { phase: "ready", rootId: driveA().root().id, workspaceId: home.workspaceId } });
  });

  it.each([
    ["a corrupt binding", (pc: PC) => writeFileSync(join(pc.dataDir, GOOGLE_BINDING_FILE), "{\"version\":1,")],
    ["a binding with an unknown field", (pc: PC) => {
      const binding = JSON.parse(readFileSync(join(pc.dataDir, GOOGLE_BINDING_FILE), "utf8"));
      writeFileSync(join(pc.dataDir, GOOGLE_BINDING_FILE), JSON.stringify({ ...binding, extra: true }));
    }],
    ["a missing binding next to a table", (pc: PC) => rmSync(join(pc.dataDir, GOOGLE_BINDING_FILE))],
    ["a bound PC that lost its table", (pc: PC) => rmSync(join(pc.dataDir, GOOGLE_TABLE_FILE))],
  ])("fails closed on %s", async (_name, damage) => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    await startOn(home);
    home.sync.stop();
    damage(home);
    const calls = driveA().calls.length;
    home.pictures["new.png"] = "new";
    publish(home);
    home.sync = boot(home);
    home.sync.resume();
    await home.sync.idle();
    expect(await home.sync.read()).toMatchObject({ state: "error" });
    expect((await home.sync.start()).status).toBe(409);
    expect(driveA().calls.length).toBe(calls);
    expect(home.activations).toHaveLength(1);
    expect(existsSync(join(home.folder!, "pictures", "new.png"))).toBe(true);
  });

  it("says why a corrupt binding pauses sync", () => {
    const home = makePC("home");
    writeFileSync(join(home.dataDir, GOOGLE_BINDING_FILE), "not json");
    home.sync = boot(home);
    expect(home.logs).toContain("[google-sync] google-binding.json is unreadable; Google sync is paused");
  });

  it("offers only Move in folder mode and never touches that folder", async () => {
    const legacy = join(root, "Drive folder");
    write(legacy, "workspace.json", "{\"legacy\":true}");
    const home = makePC("home", { bots: [bot("Counsel")] });
    home.folder = legacy;
    home.account.setSession(A);
    expect(await home.sync.read()).toMatchObject({ state: "ready", move: true, join: { first: true, pcs: 0 } });
    expect((await home.sync.start()).status).toBe(409);
    await settle(home);
    expect(files(legacy)).toEqual(["workspace.json"]);
    expect(readFileSync(join(legacy, "workspace.json"), "utf8")).toBe("{\"legacy\":true}");
    expect(readGoogleBinding(home.dataDir)).toEqual({ kind: "none" });
    expect(driveA().calls.filter((call) => call.method !== "GET")).toEqual([]);
    expect(home.activations).toEqual([]);
  });
});

describe("Google sync routes", () => {
  it("lets an authenticated relay phone read the desktop status without secrets", async () => {
    const home = makePC("home");
    await startOn(home);
    const caller = { relay: true, ...requestCredentials(true, true, false, undefined) };
    const reply = await googleSyncRoute("GET", "/api/google-sync", caller, home.sync);
    const desktop = await googleSyncRoute("GET", "/api/google-sync", { relay: false, bearerOk: true }, home.sync);
    expect(reply).toEqual(desktop);
    expect(reply?.status).toBe(200);
    expect(Object.keys(reply!.body).sort()).toEqual(["boundEmail", "email", "join", "lastSyncAt", "progress", "state"]);
    expect(JSON.stringify(reply!.body)).not.toMatch(/refresh-a|access|client-secret-test|account-a/);
  });

  it("keeps every relay write hidden without reading its body or starting sync", async () => {
    const home = makePC("home");
    const read = vi.spyOn(home.sync, "read");
    const start = vi.spyOn(home.sync, "start");
    const body = vi.fn(async () => ({}));
    const caller = { relay: true, ...requestCredentials(true, true, true, "remote-key") };
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD"]) {
      for (const path of ["/api/google-sync", "/api/google-sync/start"]) {
        expect(await googleSyncRoute(method, path, caller, home.sync, body)).toEqual({ status: 404, body: { error: "not found" } });
      }
    }
    expect(read).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(body).not.toHaveBeenCalled();
  });

  it("returns the exact status shape", async () => {
    const home = makePC("home");
    const reply = await googleSyncRoute("GET", "/api/google-sync", { relay: false, bearerOk: true }, home.sync);
    expect(reply?.status).toBe(200);
    expect(Object.keys(reply!.body).sort()).toEqual(["boundEmail", "email", "join", "lastSyncAt", "progress", "state"]);
    expect(reply!.body).toEqual({ state: "signed-out", email: null, boundEmail: null, join: null, progress: null, lastSyncAt: null });
  });

  it("starts only from ready and answers 409 otherwise", async () => {
    const home = makePC("home");
    const post = () => googleSyncRoute("POST", "/api/google-sync/start", { relay: false, bearerOk: true }, home.sync);
    expect(await post()).toMatchObject({ status: 409, body: { state: "signed-out" } });
    home.account.setSession(A);
    expect(await post()).toMatchObject({ status: 200, body: { state: "joining", email: A.email, boundEmail: A.email } });
    expect(await post()).toMatchObject({ status: 409 });
    await home.sync.idle();
    expect(await post()).toMatchObject({ status: 409, body: { state: "up-to-date" } });
  });

  it.each([
    ["an unauthenticated relay", { relay: true, ...requestCredentials(true, false, true, "remote-key") }],
    ["a relay bearer without a phone session", { relay: true, bearerOk: true }],
    ["a local phone session without a bearer", { relay: false, bearerOk: false, phoneSession: true }],
    ["an unauthenticated caller", { relay: false, bearerOk: false }],
  ])("refuses %s", async (_name, caller) => {
    const home = makePC("home");
    home.account.setSession(A);
    for (const [method, path] of [["GET", "/api/google-sync"], ["POST", "/api/google-sync/start"]]) {
      expect(await googleSyncRoute(method, path, caller, home.sync)).toEqual({ status: 404, body: { error: "not found" } });
    }
    expect(readGoogleBinding(home.dataDir)).toEqual({ kind: "none" });
  });

  it("lets a remote cookie read status but not start sync", async () => {
    const home = makePC("home");
    home.account.setSession(A);
    const caller = { relay: false, bearerOk: false, remoteCookie: true };
    expect((await googleSyncRoute("GET", "/api/google-sync", caller, home.sync))?.status).toBe(200);
    expect(await googleSyncRoute("POST", "/api/google-sync/start", caller, home.sync)).toEqual({ status: 404, body: { error: "not found" } });
    expect(readGoogleBinding(home.dataDir)).toEqual({ kind: "none" });
  });

  it("leaves other paths alone and rejects other methods", async () => {
    const home = makePC("home");
    expect(await googleSyncRoute("GET", "/api/google-account", { relay: false, bearerOk: true }, home.sync)).toBeNull();
    expect(await googleSyncRoute("PUT", "/api/google-sync", { relay: false, bearerOk: true }, home.sync)).toEqual({ status: 405, body: { error: "method not allowed" } });
  });

  it("is wired behind the API auth gate with the relay, bearer, phone-session and cookie flags", () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const route = source.indexOf("googleSyncRoute(method, path, { relay, bearerOk: credentials.bearerOk, phoneSession: credentials.phoneSession, remoteCookie: apiRequestAuthorized(false, req.headers.cookie, credentials.remoteKey, path) }, googleSync, () => readBody(req))");
    expect(route).toBeGreaterThan(source.indexOf("const gate = await phoneAccess.gate(req, res);"));
    expect(route).toBeGreaterThan(source.indexOf("const credentials = requestCredentials(relay, phone !== null, authorizedComms(req.headers.authorization, path), REMOTE_KEY);"));
    expect(route).toBeGreaterThan(source.indexOf("return json(res, 401, { error: \"unauthorized\" });"));
    expect(source.includes("const bots = profileSyncBots();")).toBe(true);
    expect(source.indexOf("googleSync.resume();")).toBeGreaterThan(source.lastIndexOf("\nsyncAllThreads();"));
  });
});

describe("auto start after sign-in", { timeout: 60_000 }, () => {
  async function homeOnA(): Promise<PC> {
    const home = makePC("home", { bots: [bot("Counsel")] });
    await startOn(home);
    return home;
  }

  it("joins an account other PCs already sync without a Start click", async () => {
    await homeOnA();
    const work = makePC("work");
    work.account.setSession(A);
    expect(await work.sync.read()).toMatchObject({ state: "joining", boundEmail: A.email });
    await work.sync.idle();
    expect(work.sync.status().state).toBe("up-to-date");
    expect(work.activations).toHaveLength(1);
  });

  it("keeps Start on an install that ever had a chat writer", async () => {
    await homeOnA();
    const work = makePC("work");
    keepStart(work);
    work.account.setSession(A);
    expect(await work.sync.read()).toMatchObject({ state: "ready", join: { first: false, pcs: 1 } });
    expect(readGoogleBinding(work.dataDir).kind).toBe("none");
  });

  it("keeps Start for the first PC on an account", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    home.account.setSession(A);
    expect(await home.sync.read()).toMatchObject({ state: "ready", join: { first: true, pcs: 0 } });
    expect(readGoogleBinding(home.dataDir).kind).toBe("none");
  });

  it.each([false, true])("keeps Start when this PC's folder sync would move (other workspace: %s)", async (other) => {
    const home = await homeOnA();
    const work = makePC("work");
    work.folder = join(root, "work-folder");
    mkdirSync(work.folder, { recursive: true });
    loadOrCreateSyncWorkspace(work.folder, other ? randomUUID() : home.workspaceId);
    work.account.setSession(A);
    const read = await work.sync.read();
    expect(read).toMatchObject({ state: "ready", move: true });
    expect(read.problem !== undefined).toBe(other);
    expect(readGoogleBinding(work.dataDir).kind).toBe("none");
  });

  it("keeps Start for a session restored at boot", async () => {
    await homeOnA();
    const work = makePC("work");
    work.sync.stop();
    work.account = new GoogleAccount(CLIENT, null, { fetch: tokenFetch, log: () => {}, awaitSession: true });
    work.sync = boot(work);
    work.account.setSession(A);
    expect(await work.sync.read()).toMatchObject({ state: "ready", join: { first: false, pcs: 1 } });
  });

  it("starts once beside a Start click and not again after signing out and in", async () => {
    await homeOnA();
    const work = makePC("work");
    work.account.setSession(A);
    await work.sync.start();
    await work.sync.read();
    await work.sync.idle();
    const binding = readGoogleBinding(work.dataDir);
    work.account.setSession(null);
    work.account.setSession(A);
    expect((await work.sync.read()).state).not.toBe("ready");
    await work.sync.idle();
    expect(work.activations).toHaveLength(1);
    expect(readGoogleBinding(work.dataDir)).toEqual(binding);
  });

  it("joins the new account's sync when another account lands without a sign-out", async () => {
    const homeA = await homeOnA();
    const homeB = makePC("home-b", { bots: [bot("Notes")] });
    await startOn(homeB, B);
    const work = makePC("work");
    work.account.setSession(A);
    work.account.setSession(B);
    expect(await work.sync.read()).toMatchObject({ state: "joining", email: B.email, boundEmail: B.email });
    await work.sync.idle();
    importPeers(work);
    expect(readGoogleBinding(work.dataDir)).toMatchObject({ kind: "ok", binding: { owner: { sub: B.sub }, phase: "ready" } });
    expect(work.workspaceId).toBe(homeB.workspaceId);
    expect(work.workspaceId).not.toBe(homeA.workspaceId);
    expect(work.bots.map((item) => item.name)).toEqual(["Notes"]);
    expect(drivePaths(driveA()).some((path) => path.includes(work.deviceId))).toBe(false);
  });

  it("keeps Start when the account that lands has no sync yet", async () => {
    await homeOnA();
    const work = makePC("work");
    work.account.setSession(A);
    work.account.setSession(B);
    expect(await work.sync.read()).toMatchObject({ state: "ready", email: B.email, join: { first: true, pcs: 0 } });
    expect(readGoogleBinding(work.dataDir).kind).toBe("none");
    expect(work.activations).toHaveLength(0);
  });

  it("leaves a PC bound to one account alone when another lands without a sign-out", async () => {
    await homeOnA();
    const homeB = makePC("home-b", { bots: [bot("Notes")] });
    await startOn(homeB, B);
    const work = makePC("work");
    await startOn(work);
    const binding = readGoogleBinding(work.dataDir);
    work.account.setSession(B);
    expect(await work.sync.read()).toMatchObject({ state: "other-account", boundEmail: A.email });
    await work.sync.idle();
    expect(work.activations).toHaveLength(1);
    expect(readGoogleBinding(work.dataDir)).toEqual(binding);
    expect(work.logs).toEqual([]);
  });
});

describe("relay pokes between PCs", { timeout: 60_000 }, () => {
  let r: Rig;
  const accesses: PhoneAccess[] = [];

  beforeEach(async () => {
    r = await rig({ enroll: false });
    r.relay.offerPokes = true;
    r.relay.forwardPokes = true;
  });

  afterEach(async () => {
    for (const access of accesses.splice(0)) await access.stop();
    await r.close();
  });

  /** Joins the relay as server/index.ts wires it: uploads poke, pokes pull. */
  async function relayed(pc: PC, extra: Partial<Parameters<typeof createGoogleSync>[0]> = {}): Promise<PhoneAccess> {
    const dir = join(pc.dataDir, "relay");
    mkdirSync(dir, { recursive: true });
    await enroll(dir, r.relay, r.config);
    const identity = readIdentity(dir);
    if (identity.kind !== "ok") throw new Error("not enrolled");
    writeAccount(dir, r.relay.accountFor(identity.value.label, pc.account.owner()!.sub));
    const access: PhoneAccess = new PhoneAccess({
      dataDir: dir,
      env: {},
      staticDir: null,
      config: () => r.config,
      saveEnabled: () => {},
      start: (options) => createPhoneRelay(options, { clock: new FakeClock(), env: {}, connector: r.relay.connector(), ctSource: null, acmeInsecureDirectories: true }),
      google: { webClientId: "web-client", sub: () => pc.account.owner()?.sub ?? null, idToken: () => null, freshIdToken: async () => null, name: () => pc.name },
      onPoked: () => pc.sync.poked(),
    });
    accesses.push(access);
    pc.sync.stop();
    pc.sync = boot(pc, { uploaded: () => access.poke(), passMs: 60_000, ...extra });
    await access.start((_req, res) => void res.end());
    await connected(access);
    await settle(pc);
    return access;
  }

  const connected = (access: PhoneAccess) => vi.waitFor(() => expect(access.status().state).toBe("connected"), { timeout: 10_000 });

  async function reply(home: PC, cut: number): Promise<{ path: string; text: string }> {
    const path = `threads-v2/${home.bots[0].syncId}/thread-Counsel/${home.writerId}/head.json`;
    const text = JSON.stringify({ thread: "thread-Counsel", cut });
    write(home.folder!, path, text);
    await settle(home);
    return { path, text };
  }

  const landed = (pc: PC, sent: { path: string; text: string }) => existsSync(join(pc.folder!, ...sent.path.split("/"))) && readFileSync(join(pc.folder!, ...sent.path.split("/")), "utf8") === sent.text;

  it("pulls a reply on the other PC as soon as it uploads, long before the next pass", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    const work = makePC("work");
    await startOn(home);
    await startOn(work);
    await relayed(home);
    await relayed(work);

    const sent = await reply(home, 2);
    await vi.waitFor(() => expect(landed(work, sent)).toBe(true), { timeout: 5_000 });
    expect(r.relay.count("poke")).toBe(1);
  });

  it("leaves the reply to the next pass when the relay is old or the other PC is off it", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    const work = makePC("work");
    await startOn(home);
    await startOn(work);
    r.relay.offerPokes = false;
    const homeRelay = await relayed(home);
    const workRelay = await relayed(work, { passMs: 500 });

    const old = await reply(home, 2);
    await vi.waitFor(() => expect(landed(work, old)).toBe(true), { timeout: 5_000 });
    expect(r.relay.count("poke")).toBe(0);
    expect(r.relay.count("control:close")).toBe(0);

    await workRelay.stop();
    r.relay.offerPokes = true;
    await homeRelay.restart();
    await connected(homeRelay);
    const missed = await reply(home, 3);
    await vi.waitFor(() => expect(r.relay.count("poke")).toBe(1));
    expect(r.relay.count("poked")).toBe(0);
    await vi.waitFor(() => expect(landed(work, missed)).toBe(true), { timeout: 5_000 });
  });

  it("does not wake a PC on another Google account", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    const work = makePC("work");
    const other = makePC("other");
    await startOn(home);
    await startOn(work);
    await startOn(other, B);
    await relayed(home);
    await relayed(work);
    await relayed(other);
    const calls = drives.get(B.sub)!.calls.length;

    const sent = await reply(home, 2);
    await vi.waitFor(() => expect(landed(work, sent)).toBe(true), { timeout: 5_000 });
    expect(r.relay.count("poked")).toBe(1);
    await other.sync.idle();
    expect(drives.get(B.sub)!.calls.length).toBe(calls);
  });

  it("keeps a rate-limit wait when poked and pulls once it ends", async () => {
    const home = makePC("home", { bots: [bot("Counsel")] });
    const work = makePC("work");
    await startOn(home);
    await startOn(work);
    await relayed(home);
    let limited = false;
    let limitedCalls = 0;
    await relayed(work, {
      fetch: (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (!limited) return driveA().fetch(input, init);
        limitedCalls++;
        return url.pathname === `/drive/v3/files/${driveA().root().id}` ? Promise.resolve(new Response(null, { status: 429 })) : driveA().fetch(input, init);
      },
    });
    limited = true;
    await settle(work);
    const calls = limitedCalls;

    const sent = await reply(home, 2);
    await vi.waitFor(() => expect(r.relay.count("poked")).toBe(1));
    await work.sync.idle();
    expect(limitedCalls).toBe(calls);
    expect(landed(work, sent)).toBe(false);
    limited = false;
    await vi.waitFor(() => expect(landed(work, sent)).toBe(true), { timeout: 5_000 });
  });
});
