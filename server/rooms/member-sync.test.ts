import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync } from "node:fs";
import { createServer } from "node:https";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { botAvatarChoiceSchema, DEFAULT_MASCOT_STYLE } from "../../shared/bot-avatar.ts";
import { DATA_DIR } from "../config.ts";
import { loopbackLookup } from "../phone-relay/testing/fake-relay.ts";
import { listenLocal } from "../phone-relay/testing/net.ts";
import { TestCa } from "../phone-relay/testing/pki.ts";
import { modelPickPatch } from "../pending-model.ts";
import * as profile from "../profile-sync.ts";
import { createRoomFixes } from "../room-fixes.ts";
import { createStartupTiming } from "../startup-timing.ts";
import { Store, type BotRecord } from "../store.ts";
import { removeTestData, testHome } from "../testing/test-home.ts";
import { chatSyncBotId } from "../thread-sync.ts";
import { closeAsksDb, configureRoomAsks } from "./asks.ts";
import { closeRoomsDb, createRoom } from "./db.ts";
import { configureRoomDoor, handleRoomDoor, hostBotChanged } from "./door.ts";
import { GuestClient } from "./guest-client.ts";
import { closeInvitesDb, ownerRoomCode } from "./invites.ts";
import { closeJoinedDb } from "./joined.ts";
import { writeRoomEntry } from "./mirror.ts";

interface BotFields {
  statSync(): unknown;
  join: typeof join;
  ATTACHMENTS_DIR: string;
  STORED_AVATAR: RegExp;
  portableSyncChanges(bot: BotRecord): Partial<BotRecord> | Record<"memoryNotes", boolean | null>;
  applySyncedBotFields(bot: BotRecord, synced: profile.SyncedBot, apply: Partial<BotRecord>): boolean;
  ensureProfileSyncWorkspace(folder: string): void;
}

// Exercise profile sync without starting index.ts or any providers.
function profileSync(store: Store, settings: profile.ProfileSyncSettings, guestClient?: Pick<GuestClient, "botSyncIdsChanged">, fields: Partial<BotFields> = {}): {
  scheduleProfilePublish(): void;
  syncProfiles(): void | Promise<void>;
  publishProfileChanges(): number;
  importProfileChanges(): Promise<void>;
  syncAllThreads(): void;
} {
  const source = ts.createSourceFile("index.ts", readFileSync(new URL("../index.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
  const names = ["syncBotId", "nextProfileSyncOperation", "publishProfileChanges", "profileSyncBots", "importProfileChanges", "syncAllThreads",
    "scheduleProfilePublish", "publishProfileChangesSafely", "syncProfiles"];
  const declarations = source.statements.filter(ts.isFunctionDeclaration).filter(node => names.includes(node.name?.text ?? ""));
  const script = ts.transpileModule(declarations.map(node => node.getText(source)).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const deps = {
    startupTiming: createStartupTiming({ write: () => {} }), ...profile, randomUUID, DATA_DIR, store, profileSyncSettings: settings, hostBotChanged,
    botTrash: null, googleSync: { held: () => false }, ensureProfileSyncWorkspace: vi.fn(),
    pruneProfileSyncSectionAliases: vi.fn(), publishRoomsSafely: () => 0, scheduleBotThreadUploads: vi.fn(),
    localSectionChanges: () => [], localOrderChanges: () => ({}), portableSyncChanges: (bot: { name: string }) => ({ name: bot.name }),
    guestClient, botAvatarChoiceSchema, DEFAULT_MASCOT_STYLE, applySyncedBotFields: () => true, updateCreatedSections: vi.fn(),
    cfg: {}, restoreLostBotAvatars: vi.fn(), publishProfilePhoto: vi.fn(), syncAvatarAsset: vi.fn(), syncAvatarAssets: new Map(), importProfilePhoto: vi.fn(), importSyncAvatar: vi.fn(),
    memorySyncLedger: {}, memoryJobDevice: {}, ensureMemorySyncDevice: vi.fn(), pinMemoryJobOwner: vi.fn(), saveMemoryLedger: vi.fn(),
    roomSyncHost: vi.fn(), importRooms: () => ({ deferred: false }), liveSyncOn: () => false, liveSync: { recheck: vi.fn() }, syncAllThreadsNow: vi.fn(),
    PROFILE_SYNC_DELAY_MS: 10_000, syncBoard: vi.fn(), botWorking: () => true, emptyExpiredTrash: vi.fn(), ...fields,
  };
  const run = new Function(...Object.keys(deps), `
    let profileSyncLastSyncAt, profilePublishTimer, profileImports = 0, profileSyncSeen = { signature: "" }, profileSyncStamps = {}, profileSyncPassed = false;
    ${script}
    return { publishProfileChanges, importProfileChanges, syncAllThreads, scheduleProfilePublish, syncProfiles };
  `);
  return run(...Object.values(deps));
}

function publish(store: Store, settings: profile.ProfileSyncSettings) {
  profileSync(store, settings).publishProfileChanges();
  return profile.loadProfileSyncSettings(DATA_DIR);
}

describe("bot edits between PCs whose clocks differ", () => {
  const NOON = 1_800_000_000_000;
  const HOUR = 3_600_000;
  let folder: string;

  beforeEach(() => {
    removeTestData(DATA_DIR);
    folder = mkdtempSync(join(testHome(), "shared-"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: NOON });
  });
  afterEach(() => { vi.useRealTimers(); });

  function pc(store = new Store(() => ({ instanceId: "fake", model: "test" })), settings: profile.ProfileSyncSettings = { ...profile.loadProfileSyncSettings(join(folder, "none")), folder, syncChats: true }) {
    const portable = (bot: BotRecord) => ({ name: bot.name, title: bot.title, description: bot.description, color: bot.color, pinned: Boolean(bot.pinned), memoryNotes: bot.memoryNotes ?? null, hidden: Boolean(bot.hidden) });
    const start = () => profileSync(store, settings, { botSyncIdsChanged: vi.fn() }, {
      portableSyncChanges: portable,
      applySyncedBotFields: (bot, _synced, apply) => Boolean(store.patchBot(bot.id, apply)),
    });
    let sync = start();
    return {
      store,
      pass: async () => { await sync.syncProfiles(); },
      edit: (patch: Partial<BotRecord>) => { store.patchBot(store.bots[0]!.id, patch); },
      bot: () => portable(store.bots[0]!),
      restart: () => {
        settings = profile.loadProfileSyncSettings(DATA_DIR);
        sync = start();
      },
      publishSoon: () => {
        sync.scheduleProfilePublish();
        vi.advanceTimersByTime(10_000);
      },
    };
  }

  it("holds the unpin until the whole log is readable and sends it once", async () => {
    const a = pc();
    const b = pc();
    a.store.createBot({ name: "Atlas" }, { seedMessages: false });
    for (const each of [a, b]) await each.pass();
    a.edit({ pinned: true });
    for (const each of [a, b]) await each.pass();
    expect(b.bot().pinned).toBe(true);
    a.edit({ color: "red" });
    await a.pass();
    b.edit({ pinned: false });
    const operations = () => profile.readSyncOperations(folder).operations;
    const before = operations();
    const pin = before.find((op) => op.changes?.pinned === true)!;
    const path = join(folder, "changes", profile.syncOperationFileName(pin));
    renameSync(path, `${path}.held`);
    mkdirSync(path);
    try {
      await b.pass();
      b.publishSoon();
      expect(operations()).toHaveLength(before.length - 1);
    } finally {
      rmdirSync(path);
      renameSync(`${path}.held`, path);
    }
    for (const each of [b, a, b]) await each.pass();
    expect([a.bot().pinned, b.bot().pinned, b.bot().color]).toEqual([false, false, "red"]);
    expect(operations()).toHaveLength(before.length + 1);
  });

  it("holds local edits when the workspace is busy on the first read after a restart", async () => {
    const a = pc();
    const b = pc();
    a.store.createBot({ name: "Atlas" }, { seedMessages: false });
    await a.pass();
    vi.setSystemTime(NOON + HOUR);
    a.edit({ pinned: true });
    await a.pass();
    vi.setSystemTime(NOON + 500);
    await b.pass();
    b.edit({ pinned: false });
    const sync = profileSync(b.store, profile.loadProfileSyncSettings(DATA_DIR), undefined, {
      ensureProfileSyncWorkspace: vi.fn().mockImplementationOnce(() => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); }),
      portableSyncChanges: bot => ({ pinned: Boolean(bot.pinned) }),
    });
    await sync.syncProfiles();
    expect(profile.readSyncOperations(folder).operations.some(op => op.changes?.pinned === false && op.recordedAt > NOON)).toBe(false);
    await sync.syncProfiles();
    await a.pass();
    expect(a.bot().pinned).toBe(false);
  });

  it.each([["a second", 1_000], ["an hour", HOUR], ["a day", 24 * HOUR]])("keeps the later edit when the first PC's clock is %s ahead", async (_name, ahead) => {
    const a = pc();
    const b = pc();
    a.store.createBot({ name: "Atlas" }, { seedMessages: false });
    await a.pass();
    await b.pass();
    vi.setSystemTime(NOON + ahead);
    a.edit({ name: "A", description: "A", pinned: true, memoryNotes: true, hidden: true });
    await a.pass();
    vi.setSystemTime(NOON + 500);
    await b.pass();
    expect(b.bot()).toMatchObject({ name: "A", description: "A", pinned: true, memoryNotes: true, hidden: true });

    const later = { name: "B", description: "B", pinned: false, memoryNotes: false, hidden: false };
    b.edit(later);
    for (const each of [b, b, a, b]) await each.pass();
    expect([a.bot(), b.bot()]).toEqual([expect.objectContaining(later), expect.objectContaining(later)]);

    a.edit({ description: "A, clock right again" });
    for (const each of [a, b, a]) await each.pass();
    expect([a.bot().description, b.bot().description]).toEqual(["A, clock right again", "A, clock right again"]);
  });

  it("keeps a new local picture when its first read fails while another picture arrives", async () => {
    const store = new Store(() => ({ instanceId: "one", model: "x" }));
    const bot = store.createBot({ name: "Atlas" }, { seedMessages: false });
    const settings = { ...profile.loadProfileSyncSettings(join(folder, "none")), folder, syncChats: true };
    let busy = false;
    const sync = profileSync(store, settings, undefined, {
      statSync: () => ({ size: 74 }), join, ATTACHMENTS_DIR: folder,
      STORED_AVATAR: /^\/api\/attachments\/(.+)$/,
      portableSyncChanges: bot => busy ? { name: bot.name } : { name: bot.name, avatarAsset: bot.avatarUrl ?? null },
      applySyncedBotFields: (bot, _remote, apply) => {
        if ("avatarAsset" in apply) store.patchBot(bot.id, { avatarUrl: String(apply.avatarAsset) });
        return true;
      },
    });
    await sync.syncProfiles();
    const first = profile.readSyncOperations(folder).operations[0]!;
    profile.writeSyncOperation(folder, profile.createSyncOperation({
      entity: "bot", entityId: first.entityId, changes: { avatarAsset: "assets/other.png" },
      operationId: "other", deviceId: "other", sequence: 1, recordedAt: NOON + 1,
    }));
    const avatarUrl = "/api/attachments/new.png";
    store.patchBot(bot.id, { avatarUrl });
    busy = true;
    await sync.syncProfiles();
    busy = false;
    await sync.syncProfiles();
    expect(store.bot(bot.id)?.avatarUrl).toBe(avatarUrl);
    expect(profile.readSyncOperations(folder).operations.some(op => op.changes?.avatarAsset === avatarUrl)).toBe(true);
  });

  it("gives a later time only to the field a fast clock touched, so an older PC's next edit of the others counts", async () => {
    const a = pc();
    const b = pc();
    a.store.createBot({ name: "Atlas" }, { seedMessages: false });
    await a.pass();
    await b.pass();
    vi.setSystemTime(NOON + HOUR);
    a.edit({ name: "Fast" });
    await a.pass();
    vi.setSystemTime(NOON + 500);
    await b.pass();
    b.edit({ name: "B", description: "First", pinned: true });
    await b.pass();
    const operations = () => profile.readSyncOperations(folder).operations.sort((left, right) => left.recordedAt - right.recordedAt);
    expect(operations().map((op) => [op.recordedAt - NOON, Object.keys(op.changes!)])).toEqual([
      [0, expect.arrayContaining(["name", "title", "description", "color"])], [500, ["description", "pinned"]], [HOUR, ["name"]], [HOUR + 1, ["name"]],
    ]);
    // 1.0.351 stamps an edit with its own clock
    profile.writeSyncOperation(folder, profile.createSyncOperation({
      entity: "bot", entityId: operations()[0]!.entityId, changes: { description: "Second" }, operationId: "older-build", deviceId: "older-pc", sequence: 1, recordedAt: NOON + 1_000,
    }));
    for (const each of [a, b]) await each.pass();
    const last = { name: "B", description: "Second", pinned: true };
    expect([a.bot(), b.bot()]).toEqual([expect.objectContaining(last), expect.objectContaining(last)]);
  });

  it.each([false, true])("completes an old pick at its original place only if offered here (%s)", async (offered) => {
    const store = new Store(() => ({ instanceId: "one", model: "x" }));
    const bot = store.createBot({ name: "Atlas" }, { seedMessages: false });
    const modelPickId = "b".repeat(32);
    Object.assign(bot, { modelPickId });
    const portable = (bot: BotRecord) => ({ name: bot.name, ...profile.syncedModelFields(bot, () => undefined) });
    const settings = { ...profile.loadProfileSyncSettings(join(folder, "none")), folder, syncChats: true, botMap: { [bot.id]: "atlas" } };
    profile.markSynced(settings.syncedHashes, { entity: "bot", entityId: "atlas", changes: portable(bot) });
    const write = (deviceId: string, at: number, changes: Record<string, unknown>) => profile.writeSyncOperation(folder, profile.createSyncOperation({
      entity: "bot", entityId: "atlas", deviceId, sequence: 1, operationId: deviceId, recordedAt: NOON + at, changes,
      ...(at && { baseCheckpoint: "seed" }),
    }));
    write("seed", 0, { name: "Atlas", instanceId: "one", model: "x" });
    write("first", 1, { instanceId: "two", model: "y", modelPickId: "a".repeat(32) });
    write("last", 2, { model: "z", modelPickId });
    const sync = profileSync(store, settings, undefined, {
      portableSyncChanges: portable,
      applySyncedBotFields: (bot, _remote, apply) => Boolean(store.patchBot(bot.id, profile.syncedModelPatch(bot, apply, () => offered, () => undefined))),
    });
    vi.setSystemTime(NOON + 400);
    await sync.syncProfiles();
    const operations = profile.readSyncOperations(folder).operations;
    expect(operations).toHaveLength(offered ? 4 : 3);
    expect(bot.modelSelection.model).toBe(offered ? "z" : "x");
    if (!offered) return;
    expect(operations.find((op) => op.deviceId === settings.deviceId)?.recordedAt).toBe(NOON + 3);
    write("third", 100, { instanceId: "one", model: "x", effort: "medium", modelMode: "pinned", modelPickId: "c".repeat(32) });
    await sync.syncProfiles();
    expect(bot.modelSelection).toMatchObject({ model: "x", effort: "medium" });
  });

  it("keeps the later model choice even if the earlier one goes out last", async () => {
    const make = () => {
      const store = new Store(() => ({ instanceId: "one", model: "x" }));
      const settings = { ...profile.loadProfileSyncSettings(join(folder, "none")), folder, syncChats: true };
      const sync = profileSync(store, settings, { botSyncIdsChanged: vi.fn() }, {
        portableSyncChanges: (bot) => ({ name: bot.name, ...profile.syncedModelFields(bot, () => undefined) }),
        applySyncedBotFields: (bot, _synced, apply) => Boolean(store.patchBot(bot.id, profile.syncedModelPatch(bot, apply, () => true, () => undefined))),
      });
      return { store, sync, pick: (instanceId: string, model: string) => {
        const bot = store.bots[0]!;
        store.patchBot(bot.id, modelPickPatch(bot, { instanceId, model, mode: "pinned" }));
      } };
    };
    const a = make();
    const b = make();
    a.store.createBot({ name: "Atlas" }, { seedMessages: false });
    for (const each of [a, b]) await each.sync.syncProfiles();
    vi.setSystemTime(NOON + 100);
    a.pick("two", "y");
    vi.setSystemTime(NOON + 200);
    b.pick("one", "z");
    b.sync.publishProfileChanges();
    vi.setSystemTime(NOON + 300);
    for (const each of [a, b, a, b]) await each.sync.syncProfiles();
    expect([a, b].map((pc) => pc.store.bots[0]!.modelSelection.model)).toEqual(["z", "z"]);
  });

  it("keeps an edit made after a start, before the first pass of that run", async () => {
    const a = pc();
    const b = pc();
    a.store.createBot({ name: "Atlas" }, { seedMessages: false });
    await a.pass();
    await b.pass();
    vi.setSystemTime(NOON + 24 * HOUR);
    a.edit({ description: "A" });
    await a.pass();
    vi.setSystemTime(NOON + 1_000);
    await b.pass();

    b.restart();
    b.edit({ description: "B" });
    b.publishSoon();
    for (const each of [b, b, a, b]) await each.pass();
    expect([a.bot().description, b.bot().description]).toEqual(["B", "B"]);
  });
});

async function setupRoom() {
  removeTestData(DATA_DIR);
  const host = "abcdefghijklmnop.wink.test";
  const device = "pc-owner-0123456789abcdef";
  const selection = () => ({ instanceId: "fake", model: "test" });
  const store = new Store(selection);
  const roomId = createRoom("TK").id;
  const group = store.createGroup("TK", [], false, undefined, undefined, { roomId });
  const folder = mkdtempSync(join(testHome(), "shared-"));
  let settings: profile.ProfileSyncSettings = { ...profile.loadProfileSyncSettings(DATA_DIR), folder, syncChats: true };
  const hostName = () => "Edward";
  configureRoomAsks({ store, hostName, instance: vi.fn(), dispatch: vi.fn(), stopTurn: vi.fn(), endSession: vi.fn(), alert: vi.fn() });
  configureRoomDoor({ store, hostName, botSyncId: id => chatSyncBotId(settings, id) });
  const ca = await TestCa.create();
  const { keyPem, certPem } = await ca.issue(host);
  const server = createServer({ key: keyPem, cert: certPem }, (req, res) => {
    void handleRoomDoor(req, res, { host, peer: "127.0.0.1" });
  });
  const port = await listenLocal(server);
  const localMap: Record<string, string> = {};
  const localBotId = (id: string) => profile.localIdForSyncId(localMap, id);
  const onChange = vi.fn<(roomId: string) => void>();
  const client = new GuestClient({
    bases: () => ["wink.test"], joiner: () => ({ name: hostName(), device }),
    https: { ca: ca.certPem, lookup: loopbackLookup, port }, localBotId, onChange,
  });
  const code = ownerRoomCode(roomId, device);
  expect((await client.seat(`wkr1:${host}:${code.id}.${code.secret}`, roomId)).ok).toBe(true);
  await expect.poll(() => client.room(roomId)?.link).toBe("live");

  const cleanup = async () => {
    client.stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    configureRoomDoor(null);
    configureRoomAsks(null);
    closeJoinedDb();
    closeAsksDb();
    closeInvitesDb();
    closeRoomsDb();
  };
  return {
    store, group, roomId, folder, hostName, selection, localMap, localBotId, client, onChange,
    get settings() { return settings; },
    set settings(next) { settings = next; },
    cleanup,
  };
}

it.each([
  { order: "the first profile publish follows the roster", bindLater: false },
  { order: "the other PC binds its copy after receiving the sync id", bindLater: true },
])("recognizes a new group member when $order", async ({ bindLater }) => {
  const ctx = await setupRoom();
  const { store, group, roomId, folder, hostName, selection, localMap, localBotId, client } = ctx;
  try {
    const room = () => client.room(roomId)!;

    const home = store.createBot({ name: "RAG" });
    store.patchGroup(group.id, { memberIds: [home.id] });
    await expect.poll(() => room().state?.bots.map(bot => bot.id)).toEqual([home.id]);
    const settings = publish(store, ctx.settings);
    ctx.settings = settings;
    const synced = profile.readSyncOperations(folder).operations.find(op => op.entity === "bot" && op.entityId === settings.botMap[home.id]);
    expect(synced?.changes?.name).toBe("RAG");
    const other = new Store(selection);
    const local = other.createBot({ name: "RAG" }, { seedMessages: false });
    if (bindLater) {
      await expect.poll(() => room().state?.botSyncIds?.[home.id]).toBe(synced!.entityId);
      expect(room().syncedBotIds).toBeUndefined();
    }
    profile.bindSyncId(localMap, local.id, synced!.entityId);
    const fixes = createRoomFixes({
      dataDir: DATA_DIR, store: other, localBotId, pane: vi.fn(), git: vi.fn(), gh: vi.fn(),
      botSend: (roomId, id, text, syncId, unshared, share, asOwner) => client.postBot(roomId, id, text, syncId, unshared, share, asOwner),
    });
    writeRoomEntry(store, { ...group, hosted: { roomId } }, { author: { kind: "host", id: "host", name: hostName() }, text: "Hello" });
    await expect.poll(() => room().entries.at(-1)?.text).toBe("Hello");
    const listed = room().syncedBotIds;
    const first = await fixes.postToGroup(local.id, { group: "TK", text: "Checklist" });

    store.patchGroup(group.id, { pinned: true });
    await expect.poll(() => room().syncedBotIds).toEqual([local.id]);
    const posted = { text: 'Posted in "TK".' };
    expect(await fixes.postToGroup(local.id, { group: "TK", text: "After pin" })).toEqual(posted);
    expect.soft(listed, "before a pin").toEqual([local.id]);
    expect(first).toEqual(posted);
  } finally {
    await ctx.cleanup();
  }
});

it("refreshes the joined room when adding a bot already synced with a member", async () => {
  const ctx = await setupRoom();
  try {
    const home = ctx.store.createBot({ name: "RAG" });
    ctx.store.patchGroup(ctx.group.id, { memberIds: [home.id] });
    ctx.settings = publish(ctx.store, ctx.settings);
    const syncId = ctx.settings.botMap[home.id]!;

    await expect.poll(() => ctx.client.room(ctx.roomId)?.state?.botSyncIds?.[home.id]).toBe(syncId);
    expect(ctx.client.room(ctx.roomId)?.syncedBotIds).toBeUndefined();

    const other = new Store(ctx.selection);
    ctx.onChange.mockClear();
    const settings = { ...ctx.settings, deviceId: randomUUID(), botMap: ctx.localMap, syncedHashes: {} };
    await profileSync(other, settings, ctx.client).importProfileChanges();
    const local = other.bot(ctx.localBotId(syncId)!)!;
    expect(ctx.onChange.mock.calls).toEqual([[ctx.roomId]]);
    expect(ctx.client.room(ctx.roomId)?.syncedBotIds).toEqual([local.id]);
    ctx.onChange.mockClear();
    ctx.client.botSyncIdsChanged(new Set([randomUUID()]));
    expect(ctx.onChange).not.toHaveBeenCalled();

    const added = await ctx.client.addBot(ctx.roomId, local.id, "RAG", "blue");
    expect(added).toEqual({ ok: true, value: { id: home.id } });
    expect(ctx.onChange).toHaveBeenCalledWith(ctx.roomId);
  } finally {
    await ctx.cleanup();
  }
});

it("sends existing bot sync ids to a connected owner when chat sync turns on", async () => {
  const ctx = await setupRoom();
  try {
    const home = ctx.store.createBot({ name: "RAG" });
    const syncId = randomUUID();
    ctx.settings = { ...ctx.settings, syncChats: false, botMap: { [home.id]: syncId } };
    ctx.store.patchGroup(ctx.group.id, { memberIds: [home.id] });
    await expect.poll(() => ctx.client.room(ctx.roomId)?.state?.bots.map((bot) => bot.id)).toEqual([home.id]);
    expect(ctx.client.room(ctx.roomId)?.state?.botSyncIds).toBeUndefined();

    ctx.settings.syncChats = true;
    ctx.settings = publish(ctx.store, ctx.settings);

    const other = new Store(ctx.selection);
    const local = other.createBot({ name: "RAG" }, { seedMessages: false });
    profile.bindSyncId(ctx.localMap, local.id, syncId);
    const fixes = createRoomFixes({
      dataDir: DATA_DIR, store: other, localBotId: ctx.localBotId, pane: vi.fn(), git: vi.fn(), gh: vi.fn(),
      botSend: (roomId, id, text, syncId, unshared, share, asOwner) => ctx.client.postBot(roomId, id, text, syncId, unshared, share, asOwner),
    });

    await expect.poll(() => ctx.client.room(ctx.roomId)?.state?.botSyncIds).toBeDefined();
    expect(ctx.client.room(ctx.roomId)?.state?.botSyncIds?.[home.id]).toBe(syncId);
    expect(await fixes.postToGroup(local.id, { group: "TK", text: "Checklist" })).toEqual({ text: 'Posted in "TK".' });
  } finally {
    await ctx.cleanup();
  }
});

it("updates visible members together when the host disconnects and reconnects the sync folder", async () => {
  const ctx = await setupRoom();
  const { store, group, client, roomId, folder, onChange } = ctx;
  try {
    const first = store.createBot().id;
    const second = store.createBot().id;
    const hidden = store.createBot().id;
    store.patchBot(hidden, { hidden: true });
    const visible = { [first]: randomUUID(), [second]: randomUUID() };
    ctx.settings.botMap = { ...visible, [hidden]: randomUUID(), [store.createBot().id]: randomUUID() };
    store.patchGroup(group.id, { memberIds: [first, second, hidden] });
    const ids = () => client.room(roomId)?.state?.botSyncIds;
    await expect.poll(ids).toEqual(visible);
    onChange.mockClear();

    ctx.settings.folder = null;
    hostBotChanged();
    await expect.poll(ids).toBeUndefined();
    ctx.settings.folder = folder;
    profileSync(store, ctx.settings).syncAllThreads();
    await expect.poll(ids).toEqual(visible);
    expect(onChange.mock.calls).toEqual([[roomId], [roomId]]);
  } finally {
    await ctx.cleanup();
  }
});
