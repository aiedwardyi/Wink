import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:https";
import { join } from "node:path";
import ts from "typescript";
import { expect, it, vi } from "vitest";

import { botAvatarChoiceSchema, DEFAULT_MASCOT_STYLE } from "../../shared/bot-avatar.ts";
import { DATA_DIR } from "../config.ts";
import { loopbackLookup } from "../phone-relay/testing/fake-relay.ts";
import { listenLocal } from "../phone-relay/testing/net.ts";
import { TestCa } from "../phone-relay/testing/pki.ts";
import * as profile from "../profile-sync.ts";
import { createRoomFixes } from "../room-fixes.ts";
import { Store } from "../store.ts";
import { removeTestData, testHome } from "../testing/test-home.ts";
import { chatSyncBotId } from "../thread-sync.ts";
import { closeAsksDb, configureRoomAsks } from "./asks.ts";
import { closeRoomsDb, createRoom } from "./db.ts";
import { configureRoomDoor, handleRoomDoor, hostBotChanged } from "./door.ts";
import { GuestClient } from "./guest-client.ts";
import { closeInvitesDb, ownerRoomCode } from "./invites.ts";
import { closeJoinedDb } from "./joined.ts";
import { writeRoomEntry } from "./mirror.ts";

// Exercise profile sync without starting index.ts or any providers.
function profileSync(store: Store, settings: profile.ProfileSyncSettings, guestClient?: GuestClient): {
  publishProfileChanges(): number;
  importProfileChanges(): Promise<void>;
  syncAllThreads(): void;
} {
  const source = ts.createSourceFile("index.ts", readFileSync(new URL("../index.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
  const names = ["syncBotId", "nextProfileSyncOperation", "publishProfileChanges", "profileSyncBots", "importProfileChanges", "syncAllThreads"];
  const declarations = source.statements.filter(ts.isFunctionDeclaration).filter(node => names.includes(node.name?.text ?? ""));
  const script = ts.transpileModule(declarations.map(node => node.getText(source)).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const deps = {
    ...profile, randomUUID, DATA_DIR, store, profileSyncSettings: settings, hostBotChanged,
    botTrash: null, googleSync: { held: () => false }, ensureProfileSyncWorkspace: vi.fn(),
    pruneProfileSyncSectionAliases: vi.fn(), publishRoomsSafely: () => 0, scheduleBotThreadUploads: vi.fn(),
    localSectionChanges: () => [], localOrderChanges: () => ({}), portableSyncChanges: (bot: { name: string }) => ({ name: bot.name }),
    guestClient, botAvatarChoiceSchema, DEFAULT_MASCOT_STYLE, applySyncedBotFields: () => true, updateCreatedSections: vi.fn(),
    cfg: {}, restoreLostBotAvatars: vi.fn(), publishProfilePhoto: vi.fn(), syncAvatarAsset: vi.fn(), importProfilePhoto: vi.fn(), importSyncAvatar: vi.fn(),
    memorySyncLedger: {}, memoryJobDevice: {}, ensureMemorySyncDevice: vi.fn(), pinMemoryJobOwner: vi.fn(), saveMemoryLedger: vi.fn(),
    roomSyncHost: vi.fn(), importRooms: () => ({ deferred: false }), liveSyncOn: () => false, liveSync: { recheck: vi.fn() }, syncAllThreadsNow: vi.fn(),
  };
  const run = new Function(...Object.keys(deps), `
    let profileSyncLastSyncAt, profileImports = 0, profileSyncSeen = { signature: "" };
    ${script}
    return { publishProfileChanges, importProfileChanges, syncAllThreads };
  `);
  return run(...Object.values(deps));
}

function publish(store: Store, settings: profile.ProfileSyncSettings) {
  profileSync(store, settings).publishProfileChanges();
  return profile.loadProfileSyncSettings(DATA_DIR);
}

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
      botSend: (...args) => client.postBot(...args),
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
      botSend: (...args) => ctx.client.postBot(...args),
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
