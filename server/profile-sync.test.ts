import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { readCodexModelCatalog } from "./drivers/codex-catalog.ts";
import { ensureMemorySyncDevice, loadMemorySyncLedger, pinMemoryJobOwner, saveMemorySyncLedger, tidiesHere, type MemorySyncLedger } from "./memory-sync.ts";
import { wholePicture } from "./picture-sync.ts";
import {
  applySyncOperations,
  bindSyncId,
  botDeletesToPublish,
  changesByStamp,
  compatibleSyncChanges,
  createSyncOperation,
  dropSyncedBot,
  emptyProfileSyncState,
  importedSyncAvatarCrop,
  loadOrCreateSyncWorkspace,
  loadProfileSyncSettings,
  localIdForSyncId,
  markImported,
  markSynced,
  mergeCreatedSections,
  mergeSyncedModelSelection,
  ownOpSyncChanges,
  planProfileImport,
  portableSyncModel,
  publishableSyncChanges,
  profileImportDue,
  syncedDeleteChoice,
  syncedModelPatch,
  forgetSynced,
  unsyncedChanges,
  parseSyncOperationText,
  readSyncAvatarAsset,
  readSyncOperations,
  readSyncOperationsAsync,
  readSyncOperationsFor,
  resolveSyncAvatarPath,
  restoreSyncedAvatar,
  saveProfileSyncSettings,
  serializeSyncOperation,
  syncAvatarMatches,
  syncOperationFileName,
  syncOperationsSignature,
  syncOperationsStatus,
  syncValueHash,
  syncedInFolder,
  writeSyncAvatarAsset,
  writeSyncOperation,
  type ProfileSyncOperation,
} from "./profile-sync.ts";

// The test setup imports the atomic writer before these simulated disk failures.
vi.hoisted(() => vi.resetModules());
vi.mock("node:fs", async (original) => ({ ...await original<typeof import("node:fs")>() }));
vi.mock("node:fs/promises", async (original) => ({ ...await original<typeof import("node:fs/promises")>() }));

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function operation(input: Partial<Parameters<typeof createSyncOperation>[0]> = {}) {
  return createSyncOperation({
    operationId: input.operationId ?? "op-1",
    deviceId: input.deviceId ?? "device-a",
    sequence: input.sequence ?? 1,
    recordedAt: input.recordedAt ?? 1_700_000_000_000,
    entity: input.entity ?? "bot",
    entityId: input.entityId ?? "bot-1",
    changes: input.changes ?? { name: "Python Tutor" },
    ...input,
  });
}

describe("profile sync operations", () => {
  it("lets the newest user photo win, and a newer clear removes it", async () => {
    const folder = mkdtempSync(join(tmpdir(), "orbit-photo-"));
    roots.push(folder);
    mkdirSync(join(folder, "changes"));
    function write(sequence: number, deviceId: string, avatarAsset: string | null) {
      const operationId = `photo-${sequence}`;
      const op = { ...operation({ sequence, operationId, deviceId, recordedAt: 100 }), entity: "photo", entityId: "profile",
        changes: { avatarAsset, avatarCleared: !avatarAsset } };
      writeFileSync(join(folder, "changes", `${sequence}-${deviceId}-${operationId}.photo`), JSON.stringify(op));
    }
    write(1, "pc-b", "assets/new.png");
    write(2, "pc-a", "assets/old.png");
    const read = readSyncOperations(folder);
    expect(read.invalidFiles).toEqual([]);
    expect(applySyncOperations(emptyProfileSyncState(), read.operations).photo?.changes).toEqual({ avatarAsset: "assets/new.png", avatarCleared: false });
    write(3, "pc-b", null);
    const next = await readSyncOperationsAsync(folder);
    expect(next.invalidFiles).toEqual([]);
    expect(applySyncOperations(emptyProfileSyncState(), next.operations).photo?.changes).toEqual({ avatarAsset: null, avatarCleared: true });
  });

  it("imports only explicitly created section names and keeps the newest at the cap", () => {
    const folder = mkdtempSync(join(tmpdir(), "orbit-profile-sync-section-"));
    roots.push(folder);
    const assigned = operation({ entity: "section", entityId: "assigned", changes: { name: "Assigned", order: 0 } });
    const parts = ownOpSyncChanges({ entity: "section", entityId: "empty", changes: { name: "Empty", createdAt: 101 } });
    const paths = parts.map((part, i) => writeSyncOperation(folder, operation({ ...part, operationId: `section-${i}`, sequence: i + 2 })));
    const legacySectionChanges = z.object({
      name: z.string().trim().min(1).max(100).optional(),
      order: z.number().int().min(0).max(10_000).optional(),
    }).strict();
    const legacyChanges = paths.map((path) => legacySectionChanges.parse(JSON.parse(readFileSync(path, "utf8")).changes));
    expect(legacyChanges).toEqual([{ name: "Empty" }]);
    const read = readSyncOperations(folder);
    expect(read.invalidFiles).toEqual([]);
    const state = applySyncOperations(emptyProfileSyncState(), [assigned, ...read.operations]);
    const saved = Array.from({ length: 100 }, (_, i) => ({ name: `Section ${i}`, createdAt: i + 1 }));
    const merged = mergeCreatedSections(saved, Object.values(state.sections));
    expect(merged).toHaveLength(100);
    expect(merged[0]).toEqual({ name: "Empty", createdAt: 101 });
    expect(merged.some(({ name }) => name === "Assigned" || name === "Section 0")).toBe(false);
  });

  it("still reads a section timestamp written as a separate op", () => {
    const name = operation({ entity: "section", entityId: "empty", changes: { name: "Empty" } });
    const timestamp = parseSyncOperationText(JSON.stringify({
      ...name, operationId: "old-timestamp", sequence: 2, changes: { createdAt: 101 },
    }));
    const state = applySyncOperations(emptyProfileSyncState(), [name, timestamp]);
    expect(mergeCreatedSections([], Object.values(state.sections))).toEqual([{ name: "Empty", createdAt: 101 }]);
  });

  it("keeps the original bot publisher across delayed and out-of-order edits", () => {
    const original = operation({ changes: { name: "Tutor", title: "", description: "", color: "blue" } });
    const peer = operation({ operationId: "peer", deviceId: "device-b", recordedAt: original.recordedAt + 1,
      baseCheckpoint: original.operationId, changes: { name: "Renamed Tutor", title: "", description: "", color: "green" } });
    expect(applySyncOperations(emptyProfileSyncState(), [peer]).botOrigins).toEqual({});
    const state = applySyncOperations(emptyProfileSyncState(), [peer, original]);
    expect(state.botOrigins).toEqual({ "bot-1": "device-a" });
    expect(state.bots["bot-1"]?.name).toBe("Renamed Tutor");
  });

  it("names a fallback publisher for a bot whose first writes point at a base that never arrived", () => {
    const full = { name: "Tutor", title: "", description: "", color: "blue" } as const;
    const first = operation({ baseCheckpoint: "lost", changes: full });
    const second = operation({ operationId: "op-2", sequence: 2, recordedAt: first.recordedAt + 1, baseCheckpoint: "lost", changes: full });
    const last = operation({ operationId: "op-3", sequence: 3, recordedAt: first.recordedAt + 2, baseCheckpoint: "op-2", changes: full });
    const day = 24 * 60 * 60_000;
    expect(applySyncOperations(emptyProfileSyncState(), [first, second, last], first.recordedAt + day).botFallbacks).toEqual({});
    const lost = applySyncOperations(emptyProfileSyncState(), [first, second, last], first.recordedAt + 15 * day);
    expect([lost.botOrigins, lost.botFallbacks]).toEqual([{}, { "bot-1": "device-a" }]);
  });

  it("leaves one PC on a bot's memory jobs in every delivery order once all its records arrive", () => {
    const created = operation({ operationId: "created", deviceId: "pc-a", changes: { name: "Tutor", title: "", description: "", color: "blue" } });
    const peer = operation({ operationId: "peer", deviceId: "pc-b", recordedAt: created.recordedAt + 1, baseCheckpoint: "created",
      changes: { name: "Renamed Tutor", title: "", description: "", color: "green" } });
    const lone = operation({ operationId: "lone", deviceId: "pc-b", baseCheckpoint: "lost", changes: { name: "Coach", title: "", description: "", color: "red" } });
    const now = created.recordedAt + 66 * 24 * 60 * 60_000;
    const machines = ["aaaaaaaaaaaa", "bbbbbbbbbbbb"];
    const owners = (...pcs: ProfileSyncOperation[][][]) => pcs.map((deliveries, i) => {
      const dir = fs.mkdtempSync(join(tmpdir(), "wink-job-owner-"));
      roots.push(dir);
      const ledger: MemorySyncLedger = { bots: {} };
      ensureMemorySyncDevice(ledger, machines[i]);
      saveMemorySyncLedger(dir, ledger);
      for (const operations of deliveries) {
        // each import runs after a restart
        const held = loadMemorySyncLedger(dir);
        const state = applySyncOperations(emptyProfileSyncState(), operations, now);
        pinMemoryJobOwner(held, "bot-1", state.botOrigins["bot-1"], state.botFallbacks["bot-1"]);
        saveMemorySyncLedger(dir, held);
      }
      return tidiesHere(loadMemorySyncLedger(dir), "bot-1", ["pc-a", "pc-b"][i]!, machines[i]);
    });
    expect(owners([[created, peer]], [[peer], [created, peer]])).toEqual([true, false]);
    expect(owners([[created], [peer, created]], [[peer], [peer], [created, peer]])).toEqual([true, false]);
    expect(owners([[peer], [created, peer]], [[created, peer]])).toEqual([true, false]);
    expect(owners([[lone]], [[lone]])).toEqual([false, true]);
  });

  it("keeps a creator with a slow clock as the bot publisher", () => {
    const other = operation({ operationId: "other", deviceId: "device-b", recordedAt: 1_700_000_000_100, entityId: "bot-2",
      changes: { name: "Coach", title: "", description: "", color: "red" } });
    const created = operation({ operationId: "created", recordedAt: 1_700_000_000_090, baseCheckpoint: "other",
      changes: { name: "Tutor", title: "", description: "", color: "blue" } });
    const peer = operation({ operationId: "peer", deviceId: "device-b", sequence: 2, recordedAt: 1_700_000_000_105, baseCheckpoint: "created",
      changes: { name: "Renamed Tutor", title: "", description: "", color: "green" } });
    const origins = { "bot-1": "device-a", "bot-2": "device-b" };
    expect(applySyncOperations(emptyProfileSyncState(), [other, created]).botOrigins).toEqual(origins);
    expect(applySyncOperations(emptyProfileSyncState(), [other, created, peer]).botOrigins).toEqual(origins);
  });

  it("replays duplicate and out-of-order records idempotently", () => {
    const newer = operation({ operationId: "op-2", deviceId: "device-b", sequence: 2, recordedAt: 1_700_000_000_002, changes: { title: "Teacher" } });
    const older = operation({ operationId: "op-1", deviceId: "device-a", sequence: 1, recordedAt: 1_700_000_000_001 });
    const first = applySyncOperations(emptyProfileSyncState(), [newer, older, newer]);
    const second = applySyncOperations(emptyProfileSyncState(), [older, newer]);
    expect(first.bots).toEqual(second.bots);
    expect(first.appliedOperationIds).toEqual(["op-1", "op-2"]);
    expect(first.bots["bot-1"]).toMatchObject({ name: "Python Tutor", title: "Teacher" });
  });

  it("retains a cross-device field conflict while choosing a deterministic value", () => {
    const state = applySyncOperations(emptyProfileSyncState(), [
      operation({ operationId: "op-a", deviceId: "device-a", changes: { name: "Tutor" } }),
      operation({ operationId: "op-b", deviceId: "device-b", recordedAt: 1_700_000_000_001, changes: { name: "Python Tutor" } }),
    ]);
    expect(state.bots["bot-1"]?.name).toBe("Python Tutor");
    expect(state.conflicts).toHaveLength(1);
    expect(state.conflicts[0]?.variants.map((variant) => variant.value)).toEqual(["Tutor", "Python Tutor"]);
  });

  it("does not conflict when a later device save is based on the earlier device's operation", () => {
    const first = operation({ operationId: "op-a", deviceId: "device-a", changes: { name: "Tutor" } });
    const second = operation({
      operationId: "op-b",
      deviceId: "device-b",
      sequence: 2,
      recordedAt: 1_700_000_000_001,
      baseCheckpoint: "op-a",
      changes: { name: "Python Tutor" },
    });
    const state = applySyncOperations(emptyProfileSyncState(), [first, second]);
    expect(state.bots["bot-1"]?.name).toBe("Python Tutor");
    expect(state.conflicts).toEqual([]);
  });

  it("still conflicts when neither device based its save on the other", () => {
    const shared = operation({ operationId: "op-0", deviceId: "device-a", changes: { name: "Seed" } });
    const first = operation({
      operationId: "op-a",
      deviceId: "device-a",
      sequence: 2,
      recordedAt: 1_700_000_000_001,
      baseCheckpoint: "op-0",
      changes: { name: "Tutor" },
    });
    const second = operation({
      operationId: "op-b",
      deviceId: "device-b",
      sequence: 2,
      recordedAt: 1_700_000_000_002,
      baseCheckpoint: "op-0",
      changes: { name: "Python Tutor" },
    });
    const state = applySyncOperations(emptyProfileSyncState(), [shared, first, second]);
    expect(state.bots["bot-1"]?.name).toBe("Python Tutor");
    expect(state.conflicts).toHaveLength(1);
    expect(state.conflicts[0]?.variants.map((variant) => variant.value)).toEqual(["Tutor", "Python Tutor"]);
  });

  it("keeps a concurrent conflict after a later save that only saw this device's own op", () => {
    const first = operation({ operationId: "op-a1", deviceId: "device-a", changes: { name: "Tutor" } });
    const second = operation({
      operationId: "op-b1",
      deviceId: "device-b",
      sequence: 2,
      recordedAt: 1_700_000_000_001,
      changes: { name: "Python Tutor" },
    });
    const conflicted = applySyncOperations(emptyProfileSyncState(), [first, second]);
    expect(conflicted.conflicts).toHaveLength(1);
    const conflictId = conflicted.conflicts[0]?.id;
    const save = operation({
      operationId: "op-b2",
      deviceId: "device-b",
      sequence: 3,
      recordedAt: 1_700_000_000_002,
      changes: { name: "Python Tutor" },
    });
    const afterSave = applySyncOperations(conflicted, [save]);
    expect(afterSave.conflicts).toHaveLength(1);
    expect(afterSave.conflicts[0]?.id).toBe(conflictId);
  });

  it("drops a resolved field conflict after a later save that saw both variants", () => {
    const first = operation({ operationId: "op-a", deviceId: "device-a", changes: { name: "Tutor" } });
    const second = operation({
      operationId: "op-b",
      deviceId: "device-b",
      sequence: 2,
      recordedAt: 1_700_000_000_001,
      changes: { name: "Python Tutor" },
    });
    const resolved = applySyncOperations(emptyProfileSyncState(), [first, second]);
    expect(resolved.conflicts).toHaveLength(1);
    const save = operation({
      operationId: "op-c",
      deviceId: "device-b",
      sequence: 3,
      recordedAt: 1_700_000_000_002,
      baseCheckpoint: "op-b",
      changes: { name: "Tutor" },
    });
    const afterSave = applySyncOperations(resolved, [save]);
    expect(afterSave.bots["bot-1"]?.name).toBe("Tutor");
    expect(afterSave.conflicts).toEqual([]);
  });

  it("binds the local-to-remote map without leaving a stale reverse alias", () => {
    const map = { localA: "remote-1", stale: "remote-1", localB: "remote-2" };
    expect(localIdForSyncId(map, "remote-1")).toBe("localA");
    bindSyncId(map, "localC", "remote-1");
    expect(map).toEqual({ localB: "remote-2", localC: "remote-1" });
  });

  it("persists reviewed resolutions across a settings reload", () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-settings-"));
    roots.push(root);
    const initial = loadProfileSyncSettings(root);
    initial.reviewedResolutions = { revision: { conflict: "variant-null" } };
    saveProfileSyncSettings(root, initial);
    expect(loadProfileSyncSettings(root).reviewedResolutions).toEqual(initial.reviewedResolutions);
  });

  it("loads a settings file written before pending bot deletes existed", () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-legacy-"));
    roots.push(root);
    writeFileSync(join(root, "profile-sync.json"), JSON.stringify({
      workspaceId: "workspace-1",
      deviceId: "device-1",
      folder: null,
      botMap: { "local-1": "global-1" },
    }));
    const settings = loadProfileSyncSettings(root);
    expect(settings.workspaceId).toBe("workspace-1");
    expect(settings.botMap).toEqual({ "local-1": "global-1" });
    expect(settings.pendingBotDeletes).toEqual([]);
  });

  it("saves sectionMap keys that include spaces", () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-section-"));
    roots.push(root);
    const initial = loadProfileSyncSettings(root);
    initial.sectionMap = { "area 1": "section-1" };
    saveProfileSyncSettings(root, initial);
    expect(loadProfileSyncSettings(root).sectionMap).toEqual({ "area 1": "section-1" });
  });

  it("refuses fields that builds parsing profile-sync.json strictly would reset on", () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-strict-"));
    roots.push(root);
    const settings = saveProfileSyncSettings(root, loadProfileSyncSettings(root));
    expect(() => saveProfileSyncSettings(root, { ...settings, openThread: "z-open" } as typeof settings)).toThrow();
    expect(JSON.parse(readFileSync(join(root, "profile-sync.json"), "utf8"))).toEqual(settings);
  });

  it("never carries usage stats: not the switch, the install id, the queue or the session marker", () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-stats-"));
    const folder = mkdtempSync(join(tmpdir(), "orbit-profile-sync-stats-folder-"));
    roots.push(root, folder);
    const stats = { "analytics.json": "{\"enabled\":true}", "stats-id": "0123456789abcdef0123456789abcdef", "stats-queue.ndjson": "{\"e\":\"screen\"}\n", "stats-active": "{\"start\":1}" };
    for (const [name, text] of Object.entries(stats)) writeFileSync(join(root, name), text);
    const settings = saveProfileSyncSettings(root, loadProfileSyncSettings(root));
    for (const field of ["statsId", "analytics", "stats"]) {
      expect(() => saveProfileSyncSettings(root, { ...settings, [field]: stats["stats-id"] } as typeof settings), field).toThrow();
    }
    loadOrCreateSyncWorkspace(folder, "workspace-1");
    writeSyncOperation(folder, operation());
    writeSyncAvatarAsset(folder, Buffer.from([1, 2, 3]), "png");
    const shared = readdirSync(folder, { recursive: true }).map(String);
    expect(shared.length).toBeGreaterThan(2);
    for (const name of shared) {
      expect(name).not.toMatch(/stats|analytics/);
      const path = join(folder, name);
      if (statSync(path).isFile()) expect(readFileSync(path, "latin1")).not.toContain(stats["stats-id"]);
    }
    expect(readFileSync(join(root, "profile-sync.json"), "utf8")).not.toMatch(/stats|analytics/);
    for (const [name, text] of Object.entries(stats)) expect(readFileSync(join(root, name), "utf8")).toBe(text);
    for (const file of ["profile-sync.ts", "google-sync.ts", "device-sync.ts", "memory-sync.ts", "picture-sync.ts", "thread-sync.ts", "thread-sync-v2.ts", "thread-sync-v2-store.ts", "sync-roots.ts"]) {
      expect(readFileSync(new URL(file, import.meta.url), "utf8"), file).not.toMatch(/stats-id|stats-queue|stats-active|analytics\.json|usage-stats/);
    }
  });

  it("keeps a delete tombstone from being undone by delayed offline edits", () => {
    const state = applySyncOperations(emptyProfileSyncState(), [
      operation({ operationId: "create", changes: { name: "Old" } }),
      operation({ operationId: "delete", deviceId: "device-b", sequence: 2, recordedAt: 1_700_000_000_010, deleted: true, changes: undefined }),
      operation({ operationId: "late-edit", deviceId: "device-a", sequence: 3, recordedAt: 1_700_000_000_011, changes: { name: "Resurrected" } }),
    ]);
    expect(state.bots["bot-1"]).toBeUndefined();
    expect(state.tombstones["bot:bot-1"]?.operationId).toBe("delete");
  });

  it("deletes only the matching entity namespace", () => {
    const state = applySyncOperations(emptyProfileSyncState(), [
      operation({ operationId: "bot-create", entity: "bot", entityId: "same-id", changes: { name: "Tutor" } }),
      operation({ operationId: "section-create", entity: "section", entityId: "same-id", changes: { name: "Area" } }),
      operation({ operationId: "bot-delete", entity: "bot", entityId: "same-id", deleted: true, changes: undefined, sequence: 3, recordedAt: 1_700_000_000_003 }),
    ]);
    expect(state.bots["same-id"]).toBeUndefined();
    expect(state.sections["same-id"]).toMatchObject({ id: "same-id", name: "Area" });
  });

  it("round trips atomic folder records and reports corrupt files without applying them", () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-"));
    roots.push(root);
    const record = operation({ operationId: "folder-op" });
    const path = writeSyncOperation(root, record);
    expect(path).toContain(syncOperationFileName(record));
    expect(parseSyncOperationText(serializeSyncOperation(record))).toEqual(record);
    const result = readSyncOperations(root);
    expect(result.operations).toEqual([record]);
    expect(result.invalidFiles).toEqual([]);
    expect(result.truncated).toBe(false);
  });

  it("reads a long change log off the event loop with a bounded number of files open", async () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-bounded-"));
    roots.push(root);
    for (let index = 0; index < 200; index++) writeSyncOperation(root, operation({ operationId: `op-${index}`, sequence: index + 1 }));
    const readFile = fsp.readFile;
    let open = 0;
    let most = 0;
    vi.spyOn(fsp, "readFile").mockImplementation(async (...args: Parameters<typeof readFile>) => {
      most = Math.max(most, ++open);
      try {
        return await readFile(...args);
      } finally {
        open--;
      }
    });
    try {
      const read = await readSyncOperationsAsync(root);
      expect(read).toEqual(readSyncOperations(root));
      expect(read.operations).toHaveLength(200);
    } finally {
      vi.restoreAllMocks();
    }
    expect(most).toBeLessThanOrEqual(32);
  });

  it("drops a change log read when the sync target moves during it", async () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-moved-"));
    roots.push(root);
    writeSyncOperation(root, operation());
    let target = "folder-a\nworkspace-a";
    expect(await readSyncOperationsFor(root, () => target)).toEqual(readSyncOperations(root));
    const moved = readSyncOperationsFor(root, () => target);
    target = "folder-b\nworkspace-b";
    expect(await moved).toBeNull();
  });

  it("never treats a busy change directory as an empty workspace", async () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-busy-"));
    roots.push(root);
    writeFileSync(join(root, "changes"), "");
    expect.soft(await readSyncOperationsFor(root, () => "work")).toBeNull();
    expect.soft(readSyncOperations(root).invalidFiles).not.toEqual([]);
    const synced = { "bot:bot-1:pinned": syncValueHash(true) };
    expect(syncedInFolder(synced, root)).toEqual(synced);
  });

  it("does not replace a workspace when its record cannot be read", () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-busy-"));
    roots.push(root);
    loadOrCreateSyncWorkspace(root, "first");
    const busy = vi.spyOn(fs, "readFileSync").mockImplementationOnce(() => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); });
    try {
      expect(() => loadOrCreateSyncWorkspace(root, "second")).toThrow("busy");
    } finally {
      busy.mockRestore();
    }
    expect(loadOrCreateSyncWorkspace(root, "second")).toBe("first");
  });

  it("never acknowledges a pending unpin against a log missing the pin", async () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-busy-"));
    roots.push(root);
    writeSyncOperation(root, operation({ changes: { name: "Tutor", pinned: false } }));
    const pin = writeSyncOperation(root, operation({ operationId: "pin", sequence: 2, changes: { pinned: true } }));
    writeSyncOperation(root, operation({ operationId: "color", sequence: 3, changes: { color: "red" } }));
    const local = { entity: "bot" as const, entityId: "bot-1", changes: { pinned: false } };
    const synced = {};
    markSynced(synced, { ...local, changes: { pinned: true } });
    const read = fsp.readFile;
    const busy = vi.spyOn(fsp, "readFile").mockImplementation((path, options) => {
      if (path === pin) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return read(path, options);
    });
    try {
      const remote = await readSyncOperationsFor(root, () => "work");
      if (remote) {
        const state = applySyncOperations(emptyProfileSyncState(), remote.operations);
        markImported(synced, "bot", local.entityId, state.bots[local.entityId]!, {}, local.changes);
      }
    } finally {
      busy.mockRestore();
    }
    const full = await readSyncOperationsFor(root, () => "work");
    const state = applySyncOperations(emptyProfileSyncState(), full!.operations);
    const plan = planProfileImport({ state, deviceId: "b", workspaceId: "w", synced, botMap: { b: local.entityId },
      local: [{ id: "b", name: "Tutor", changes: { name: "Tutor", ...local.changes } }], localOrder: {} });
    expect(plan.bots[0]!.apply).not.toHaveProperty("pinned");
    expect(unsyncedChanges(synced, [local])).toEqual([local]);
  });

  it("keeps a pending edit when an older value agrees during an incomplete listing", () => {
    const synced = {};
    const local = { entity: "bot" as const, entityId: "tutor", changes: { pinned: false } };
    markSynced(synced, { ...local, changes: { pinned: true } });
    markImported(synced, "bot", "tutor", { pinned: false, color: "red" }, { color: "red" }, { pinned: false, color: "red" });
    expect(unsyncedChanges(synced, [local])).toEqual([local]);
  });

  it("detects an arriving auto notes record without another bot edit", () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-notes-arrival-"));
    roots.push(root);
    writeSyncOperation(root, operation());
    const signature = syncOperationsSignature(root);
    const seen = { signature, invalid: false, missingAssets: [] };
    expect(profileImportDue(seen, signature, root)).toBe(false);
    const notes = operation({ operationId: "notes", sequence: 2, changes: { memoryNotes: false } });
    writeFileSync(join(root, "changes", "notes.notes"), serializeSyncOperation(notes));
    const next = syncOperationsSignature(root);
    expect(next).not.toBe(signature);
    expect(profileImportDue(seen, next, root)).toBe(true);
    const read = readSyncOperations(root);
    expect(read.invalidFiles).toEqual([]);
    expect(applySyncOperations(emptyProfileSyncState(), read.operations).bots["bot-1"]?.memoryNotes).toBe(false);
  });

  it("answers status like a full read and rereads only when the change folder moves", async () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-status-"));
    roots.push(root);
    const full = () => {
      const read = readSyncOperations(root);
      return { operations: read.operations.length, invalidFiles: read.invalidFiles };
    };
    const reads = vi.spyOn(fsp, "readFile");
    try {
      expect(await syncOperationsStatus(root)).toEqual(full());
      const first = writeSyncOperation(root, operation());
      expect(await syncOperationsStatus(root)).toEqual(full());
      reads.mockClear();
      expect(await syncOperationsStatus(root)).toEqual({ operations: 1, invalidFiles: [] });
      expect(await syncOperationsStatus(root)).toEqual({ operations: 1, invalidFiles: [] });
      expect(reads).not.toHaveBeenCalled();
      const second = operation({ operationId: "op-2", sequence: 2 });
      const arrived = join(root, "changes", syncOperationFileName(second));
      writeFileSync(arrived, "{");
      expect(await syncOperationsStatus(root)).toEqual(full());
      expect(reads).toHaveBeenCalled();
      expect((await syncOperationsStatus(root)).invalidFiles).toEqual([syncOperationFileName(second)]);
      writeFileSync(arrived, serializeSyncOperation(second));
      expect(await syncOperationsStatus(root)).toEqual({ operations: 2, invalidFiles: [] });
      writeSyncOperation(root, { ...operation(), changes: { name: "Renamed" } });
      expect(await syncOperationsStatus(root)).toEqual(full());
      unlinkSync(first);
      expect(await syncOperationsStatus(root)).toEqual({ operations: 1, invalidFiles: [] });
    } finally {
      reads.mockRestore();
    }
  });

  it("reads the change log once for status asks that arrive together", async () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-status-"));
    roots.push(root);
    writeSyncOperation(root, operation());
    const syncReads = vi.spyOn(fs, "readFileSync");
    const reads = vi.spyOn(fsp, "readFile");
    try {
      expect(await Promise.all([syncOperationsStatus(root), syncOperationsStatus(root), syncOperationsStatus(root)])).toEqual(Array(3).fill({ operations: 1, invalidFiles: [] }));
      expect(reads).toHaveBeenCalledTimes(1);
      expect(syncReads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
      syncReads.mockRestore();
    }
  });

  it("reports invalid auto notes records and ignores unfinished writes", () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-notes-invalid-"));
    roots.push(root);
    writeSyncOperation(root, operation());
    const directory = join(root, "changes");
    writeFileSync(join(directory, "invalid.notes"), "{");
    const signature = syncOperationsSignature(root);
    writeFileSync(join(directory, "pending.notes.tmp"), "{");
    expect(syncOperationsSignature(root)).toBe(signature);
    const read = readSyncOperations(root);
    expect(read.operations).toHaveLength(1);
    expect(read.invalidFiles).toEqual(["invalid.notes"]);
  });

  it("carries a custom avatar asset through a bot operation", () => {
    const record = operation({ operationId: "avatar-op", changes: { name: "Tutor", avatarAsset: "assets/abc123.png" } });
    expect(record.changes).toMatchObject({ avatarAsset: "assets/abc123.png" });
    const cleared = operation({ operationId: "avatar-clear", changes: { name: "Tutor", avatarAsset: null } });
    expect(cleared.changes).toMatchObject({ avatarAsset: null });
  });

  it.each(["icon-31", "peach", null])("keeps supported avatar %s in the normal bot op", (mascotStyle) => {
    const item = { entity: "bot" as const, entityId: "bot-1", changes: { name: "Tutor", mascotStyle } };
    expect(ownOpSyncChanges(item)).toEqual([item]);
    expect(syncOperationFileName(operation({ changes: item.changes }))).toMatch(/\.json$/);
  });
});

describe("sync avatar assets", () => {
  it("leaves no partial picture after a full disk interrupts the write", () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-avatar-full-"));
    roots.push(root);
    const bytes = Buffer.from("a complete picture");
    const write = fs.writeFileSync;
    const full = vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
      write(file, Buffer.from(data as Uint8Array).subarray(0, 8), options);
      throw Object.assign(new Error("full"), { code: "ENOSPC" });
    });
    try {
      expect(() => writeSyncAvatarAsset(root, bytes, "png")).toThrow("full");
    } finally {
      full.mockRestore();
    }
    expect(readdirSync(join(root, "assets"))).toEqual([]);
    expect(readSyncAvatarAsset(root, writeSyncAvatarAsset(root, bytes, "png"))?.bytes).toEqual(bytes);
  });

  it("rejects a fragment and takes the repaired picture without another edit", () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-avatar-piece-"));
    roots.push(root);
    const bytes = Buffer.from("a complete picture");
    const name = writeSyncAvatarAsset(root, bytes, "png");
    writeFileSync(join(root, name), bytes.subarray(0, 8));
    const seen = { signature: "log", invalid: false, missingAssets: [name] };
    expect.soft(readSyncAvatarAsset(root, name)).toBeNull();
    expect.soft(profileImportDue(seen, "log", root)).toBe(false);
    expect(writeSyncAvatarAsset(root, bytes, "png")).toBe(name);
    expect(profileImportDue(seen, "log", root)).toBe(true);
    expect(readSyncAvatarAsset(root, name)?.bytes).toEqual(bytes);
  });

  it("round trips avatar bytes through save and import", () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-avatar-"));
    roots.push(root);
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const name = writeSyncAvatarAsset(root, bytes, "png");
    expect(name).toMatch(/^assets\/[0-9a-f]{64}\.png$/);
    expect(writeSyncAvatarAsset(root, bytes, "png")).toBe(name);
    const back = readSyncAvatarAsset(root, name);
    expect(back?.ext).toBe("png");
    expect(back?.bytes.equals(bytes)).toBe(true);
  });

  it("rejects paths that escape the sync folder", () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-avatar-evil-"));
    roots.push(root);
    for (const evil of ["../evil.png", "assets/../../evil.png", "/etc/passwd", "assets/evil.svg", "assets/.png", 42, null]) {
      expect(resolveSyncAvatarPath(root, evil)).toBeNull();
      expect(readSyncAvatarAsset(root, evil)).toBeNull();
    }
    expect(resolveSyncAvatarPath(root, "assets/missing.png")).toBeNull();
  });

  it("caps avatar file size", () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-avatar-cap-"));
    roots.push(root);
    expect(() => writeSyncAvatarAsset(root, Buffer.alloc(16), "png", 8)).toThrow();
    const name = writeSyncAvatarAsset(root, Buffer.alloc(8), "png", 8);
    expect(resolveSyncAvatarPath(root, name, 4)).toBeNull();
    expect(() => writeSyncAvatarAsset(root, Buffer.from([1]), "svg")).toThrow();
  });

  it("keeps a mascot icon through save and import on a fresh state", () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-avatar-crop-"));
    roots.push(root);
    const avatarAsset = writeSyncAvatarAsset(root, Buffer.from([1, 2, 3]), "png");
    writeSyncOperation(root, operation({
      operationId: "crop-op",
      changes: { name: "Tutor", mascotStyle: "icon-05", avatarAsset, avatarCrop: "mascot" },
    }));
    const bot = applySyncOperations(emptyProfileSyncState(), readSyncOperations(root).operations).bots["bot-1"]!;
    expect(bot.mascotStyle).toBe("icon-05");
    expect(bot.avatarAsset).toBe(avatarAsset);
    expect(importedSyncAvatarCrop(bot.avatarCrop, undefined)).toBe("mascot");
    expect(importedSyncAvatarCrop(bot.avatarCrop, "square")).toBe("mascot");
  });

  it("imports an op without avatarCrop with the old photo crop", () => {
    const bot = applySyncOperations(emptyProfileSyncState(), [
      operation({ changes: { name: "Tutor", avatarAsset: "assets/abc123.png" } }),
    ]).bots["bot-1"]!;
    expect(bot.avatarCrop).toBeUndefined();
    expect(importedSyncAvatarCrop(bot.avatarCrop, undefined)).toBe("circle");
    expect(importedSyncAvatarCrop(bot.avatarCrop, "mascot")).toBe("circle");
    expect(importedSyncAvatarCrop(bot.avatarCrop, "rounded")).toBe("rounded");
  });

  it("matches identical avatar bytes so a second import keeps the attachment", () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-avatar-match-"));
    roots.push(root);
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x09]);
    const name = writeSyncAvatarAsset(root, bytes, "png");
    expect(syncAvatarMatches(root, name, Buffer.from(bytes))).toBe(true);
    expect(syncAvatarMatches(root, name, Buffer.from([0x89, 0x50]))).toBe(false);
    expect(syncAvatarMatches(root, "assets/missing.png", bytes)).toBe(false);
  });

  it("distinguishes a broken attachment from a local edit after the old shared copy disappears", () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-avatar-"));
    roots.push(root);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    const synced = { "bot:bot-1:avatarAsset": syncValueHash("assets/gone.png") };
    writeFileSync(join(root, "photo.png"), png.subarray(0, 8));
    expect(restoreSyncedAvatar(root, synced, "bot-1", root, "photo.png", wholePicture)).toBe("fragment");
    writeFileSync(join(root, "photo.png"), png);
    expect(restoreSyncedAvatar(root, synced, "bot-1", root, "photo.png", wholePicture)).toBe(false);
  });

  it.each(["missing", "full"])("holds an old partial attachment while its repair is blocked (%s)", (issue) => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-avatar-"));
    roots.push(root);
    const bytes = Buffer.from("a complete picture");
    const asset = writeSyncAvatarAsset(root, bytes, "png");
    const synced = { "bot:bot-1:avatarAsset": syncValueHash(asset) };
    writeFileSync(join(root, "photo.png"), bytes.subarray(0, 4));
    if (issue === "missing") unlinkSync(join(root, asset));
    const full = vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); });
    try {
      expect(restoreSyncedAvatar(root, synced, "bot-1", root, "photo.png")).toBe("unavailable");
    } finally {
      full.mockRestore();
    }
    writeSyncAvatarAsset(root, bytes, "png");
    expect(restoreSyncedAvatar(root, synced, "bot-1", root, "photo.png")).toBe(true);
    expect(readFileSync(join(root, "photo.png"))).toEqual(bytes);
  });

  it("restores missing or partial copies of the last synced picture, leaving other files alone", () => {
    const root = mkdtempSync(join(tmpdir(), "orbit-profile-sync-avatar-restore-"));
    roots.push(root);
    const attachments = join(root, "attachments");
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x07]);
    const asset = writeSyncAvatarAsset(root, bytes, "png");
    writeSyncAvatarAsset(root, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x08]), "png");
    const synced = { "bot:bot-1:avatarAsset": syncValueHash(asset) };
    const write = fs.writeFileSync;
    const full = vi.spyOn(fs, "writeFileSync").mockImplementationOnce((file, data, options) => {
      write(file, Buffer.from(data as Uint8Array).subarray(0, 2), options);
      throw Object.assign(new Error("full"), { code: "ENOSPC" });
    });
    try {
      expect(restoreSyncedAvatar(root, synced, "bot-1", attachments, "lost.png")).toBe(false);
    } finally {
      full.mockRestore();
    }
    expect(readdirSync(attachments)).toEqual([]);
    expect(restoreSyncedAvatar(root, {}, "bot-1", attachments, "lost.png")).toBe(false);
    expect(restoreSyncedAvatar(root, synced, "bot-1", attachments, "lost.jpg")).toBe(false);
    expect(restoreSyncedAvatar(root, synced, "bot-1", attachments, "../lost.png")).toBe(false);
    expect(restoreSyncedAvatar(root, synced, "bot-1", attachments, "lost.png")).toBe(true);
    expect(readFileSync(join(attachments, "lost.png")).equals(bytes)).toBe(true);
    writeFileSync(join(attachments, "lost.png"), bytes.subarray(0, 2));
    expect(restoreSyncedAvatar(root, synced, "bot-1", attachments, "lost.png")).toBe(true);
    expect(readFileSync(join(attachments, "lost.png"))).toEqual(bytes);
    writeFileSync(join(attachments, "kept.png"), "kept");
    expect(restoreSyncedAvatar(root, synced, "bot-1", attachments, "kept.png")).toBe(false);
    expect(readFileSync(join(attachments, "kept.png"), "utf8")).toBe("kept");
  });
});

describe("automatic bot sync", () => {
  type Device = {
    id: string;
    bots: Map<string, { name: string; hidden?: boolean; changes: Record<string, unknown> }>;
    botMap: Record<string, string>;
    synced: Record<string, string>;
    sequence: number;
    created: number;
  };
  const device = (id: string): Device => ({ id, bots: new Map(), botMap: {}, synced: {}, sequence: 1, created: 0 });
  const log: ProfileSyncOperation[] = [];
  let clock = 1_700_000_000_000;

  function publish(host: Device): ProfileSyncOperation[] {
    const record = (input: Omit<Parameters<typeof createSyncOperation>[0], "operationId" | "deviceId" | "sequence" | "recordedAt">) => {
      const sequence = host.sequence++;
      return createSyncOperation({ ...input, operationId: `${host.id}-${sequence}`, deviceId: host.id, sequence, recordedAt: clock++ });
    };
    const changed = unsyncedChanges(host.synced, [...host.bots].map(([localId, bot]) => ({
      entity: "bot" as const,
      entityId: (host.botMap[localId] ??= `g-${host.id}-${localId}`),
      changes: bot.changes,
    })));
    const operations = changed.flatMap((unsynced) => ownOpSyncChanges(compatibleSyncChanges(host.synced, unsynced)).map((item) => {
      markSynced(host.synced, item);
      return record(item);
    }));
    for (const [localId, globalId] of Object.entries(host.botMap)) {
      if (host.bots.has(localId)) continue;
      operations.push(record({ entity: "bot", entityId: globalId, deleted: true }));
      delete host.botMap[localId];
      forgetSynced(host.synced, "bot", globalId);
    }
    log.push(...operations);
    return operations;
  }

  function planFor(host: Device, lost: { restore?: boolean; pendingBotDeletes?: string[] } = {}) {
    const state = applySyncOperations(emptyProfileSyncState(), log);
    const plan = planProfileImport({
      state,
      deviceId: host.id,
      workspaceId: "workspace",
      synced: host.synced,
      botMap: host.botMap,
      local: [...host.bots].map(([id, bot]) => ({ id, name: String(bot.changes.name), hidden: bot.hidden, changes: bot.changes })),
      localOrder: {},
      ...lost,
    });
    return { state, plan };
  }

  function importInto(host: Device, lost: Parameters<typeof planFor>[1] = {}) {
    const { state, plan } = planFor(host, lost);
    for (const item of plan.bots) {
      const localId = item.localId ?? `${host.id}-bot-${++host.created}`;
      const bot = host.bots.get(localId) ?? { name: "", changes: {} };
      const { id: _id, ...applied } = item.apply;
      Object.assign(bot.changes, applied);
      host.bots.set(localId, bot);
      bindSyncId(host.botMap, localId, item.globalId);
      markImported(host.synced, "bot", item.globalId, state.bots[item.globalId]!, item.apply, bot.changes);
    }
    for (const item of plan.remove) {
      host.bots.delete(item.localId);
      delete host.botMap[item.localId];
    }
    return plan;
  }

  afterEach(() => {
    log.length = 0;
  });

  it("publishes only the bots and fields that changed", () => {
    const a = device("a");
    a.bots.set("tutor", { name: "Tutor", changes: { name: "Tutor", title: "Teacher", color: "blue" } });
    a.bots.set("coder", { name: "Coder", changes: { name: "Coder", title: "Engineer", color: "green" } });
    expect(publish(a)).toHaveLength(2);
    expect(publish(a)).toEqual([]);
    a.bots.get("coder")!.changes.title = "Staff engineer";
    const operations = publish(a);
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatchObject({ entityId: "g-a-coder", changes: { title: "Staff engineer" } });
  });

  it("imports a new bot without echoing it back or re-applying its own ops", () => {
    const a = device("a");
    const b = device("b");
    a.bots.set("tutor", { name: "Tutor", changes: { name: "Tutor", description: "Teaches Python", color: "blue", model: "opus" } });
    publish(a);
    importInto(b);
    expect([...b.bots.values()][0]!.changes).toEqual({ name: "Tutor", description: "Teaches Python", color: "blue", model: "opus" });
    expect(publish(b)).toEqual([]);
    expect(importInto(a).bots[0]!.apply).toEqual({});
    expect(importInto(b).bots[0]!.apply).toEqual({});
  });

  it("keeps a local edit that has not published yet over an older remote value", () => {
    const a = device("a");
    const b = device("b");
    a.bots.set("tutor", { name: "Tutor", changes: { name: "Tutor", color: "blue" } });
    publish(a);
    importInto(b);
    a.bots.get("tutor")!.changes.color = "red";
    publish(a);
    const local = [...b.bots.values()][0]!;
    local.changes.color = "green";
    expect(importInto(b).bots[0]!.apply).toEqual({});
    expect(local.changes.color).toBe("green");
    expect(publish(b)[0]).toMatchObject({ changes: { color: "green" } });
    expect(importInto(a).bots[0]!.apply).toEqual({ color: "green" });
  });

  it("deletes a bot deleted on another device once and never brings it back", () => {
    const a = device("a");
    const b = device("b");
    a.bots.set("tutor", { name: "Tutor", changes: { name: "Tutor", chiefOfStaff: true } });
    publish(a);
    importInto(b);
    const [[bLocalId, bBot]] = [...b.bots];
    bBot!.changes.name = "Tutor 2";
    a.bots.delete("tutor");
    // a has not published the delete yet: b's edit must not recreate it
    publish(b);
    expect(importInto(a).bots).toEqual([]);
    expect(a.bots.size).toBe(0);
    expect(publish(a)).toMatchObject([{ entityId: "g-a-tutor", deleted: true }]);
    expect(importInto(a).bots).toEqual([]);
    expect(importInto(b).remove).toEqual([{ globalId: "g-a-tutor", localId: bLocalId, tombstoneId: "a-2" }]);
    expect(b.bots.has(bLocalId)).toBe(false);
    expect(b.botMap[bLocalId]).toBeUndefined();
    expect(publish(b)).toEqual([]);
    expect(importInto(b).remove).toEqual([]);
    expect(importInto(b).bots).toEqual([]);
    expect(applySyncOperations(emptyProfileSyncState(), log).bots).toEqual({});
  });

  it("deletes a bot still hidden from an earlier tombstone", () => {
    const a = device("a");
    const b = device("b");
    a.bots.set("tutor", { name: "Tutor", changes: { name: "Tutor" } });
    publish(a);
    importInto(b);
    const [[bLocalId, bBot]] = [...b.bots];
    a.bots.delete("tutor");
    const [tombstone] = publish(a);
    bBot!.hidden = true;
    markSynced(b.synced, { entity: "bot", entityId: "g-a-tutor", changes: { deleted: tombstone!.operationId } });
    expect(importInto(b).remove).toEqual([{ globalId: "g-a-tutor", localId: bLocalId, tombstoneId: tombstone!.operationId }]);
    expect(b.bots.has(bLocalId)).toBe(false);
  });

  it("keeps a bot the user restored after that tombstone", () => {
    const a = device("a");
    const b = device("b");
    a.bots.set("tutor", { name: "Tutor", changes: { name: "Tutor" } });
    publish(a);
    importInto(b);
    const [[bLocalId, bBot]] = [...b.bots];
    a.bots.delete("tutor");
    const [tombstone] = publish(a);
    bBot!.hidden = false;
    markSynced(b.synced, { entity: "bot", entityId: "g-a-tutor", changes: { deleted: tombstone!.operationId } });
    expect(importInto(b).remove).toEqual([]);
    expect(b.bots.has(bLocalId)).toBe(true);
    expect(bBot!.hidden).toBe(false);
  });

  it("leaves a bot the snapshot omits when there is no tombstone", () => {
    const plan = planProfileImport({
      state: emptyProfileSyncState(),
      deviceId: "b",
      workspaceId: "workspace",
      synced: {},
      botMap: { local: "g-missing" },
      local: [{ id: "local", name: "Local", hidden: false, changes: { name: "Local" } }],
      localOrder: {},
    });
    expect(plan.remove).toEqual([]);
    expect(plan.bots).toEqual([]);
  });

  it("leaves a bot hidden by hand when nothing tombstoned it", () => {
    const a = device("a");
    const b = device("b");
    a.bots.set("tutor", { name: "Tutor", changes: { name: "Tutor" } });
    publish(a);
    importInto(b);
    const [[bLocalId, bBot]] = [...b.bots];
    bBot!.hidden = true;
    expect(importInto(b).remove).toEqual([]);
    expect(b.bots.get(bLocalId)!.hidden).toBe(true);
  });

  it("hides instead of deleting when the Local VM refuses", () => {
    expect(syncedDeleteChoice({ tombstoned: true, markerMatches: false, hidden: false, vmRefused: true })).toBe("hide");
    expect(syncedDeleteChoice({ tombstoned: true, markerMatches: true, hidden: true, vmRefused: true })).toBe("hide");
    expect(syncedDeleteChoice({ tombstoned: true, markerMatches: false, hidden: false, vmRefused: false })).toBe("delete");
    expect(syncedDeleteChoice({ tombstoned: false, markerMatches: false, hidden: true, vmRefused: true })).toBe("keep");
  });

  it("keeps a picked mascot icon when a legacy bot with no style publishes null", () => {
    const a = device("a");
    const b = device("b");
    a.bots.set("idle", { name: "Idle", changes: { name: "Idle", mascotStyle: "icon-11", avatarCrop: "mascot" } });
    publish(a);
    b.botMap.idle = "g-a-idle";
    b.bots.set("idle", { name: "Idle", changes: { name: "Idle", mascotStyle: null } });
    publish(b);
    importInto(a);
    importInto(b);
    expect(a.bots.get("idle")!.changes.mascotStyle).toBe("icon-11");
    expect(b.bots.get("idle")!.changes.mascotStyle).toBe("icon-11");
    expect(b.bots.get("idle")!.changes.avatarCrop).toBe("mascot");
  });

  it("applies a remote mascot icon over a legacy local bot with no style", () => {
    const a = device("a");
    const b = device("b");
    a.bots.set("idle", { name: "Idle", changes: { name: "Idle", mascotStyle: "icon-11" } });
    publish(a);
    b.botMap.idle = "g-a-idle";
    b.bots.set("idle", { name: "Idle", changes: { name: "Idle", mascotStyle: null } });
    expect(importInto(b).bots[0]!.apply).toEqual({ mascotStyle: "icon-11" });
    expect(b.bots.get("idle")!.changes.mascotStyle).toBe("icon-11");
  });

  it("keeps and publishes a differing local value on a mapping made before auto sync", () => {
    const a = device("a");
    const b = device("b");
    a.bots.set("tutor", { name: "Tutor", changes: { name: "Tutor", description: "old remote" } });
    publish(a);
    // mapped by a manual sync, upgraded with no baseline
    b.bots.set("tutor", { name: "Tutor", changes: { name: "Tutor", description: "new unsaved" } });
    b.botMap.tutor = "g-a-tutor";
    expect(importInto(b).bots[0]!.apply).toEqual({});
    expect(b.bots.get("tutor")!.changes.description).toBe("new unsaved");
    expect(publish(b)).toMatchObject([{ entityId: "g-a-tutor", changes: { description: "new unsaved" } }]);
    expect(importInto(a).bots[0]!.apply).toEqual({ description: "new unsaved" });
  });

  it("keeps the later model, AI and effort together when only the model changed there", () => {
    const a = device("a");
    const b = device("b");
    const pick = { instanceId: "one", model: "x", modelMode: "pinned", effort: "high", modelPickId: "0".repeat(32) };
    a.bots.set("tutor", { name: "Tutor", changes: { name: "Tutor", ...pick } });
    publish(a);
    importInto(b);
    Object.assign(a.bots.get("tutor")!.changes, { instanceId: "two", model: "y", effort: null, modelPickId: "a".repeat(32) });
    const later = { ...pick, model: "z", modelPickId: "b".repeat(32) };
    Object.assign(b.bots.get("b-bot-1")!.changes, later);
    publish(a);
    publish(b);
    importInto(a);
    importInto(b);
    expect(planFor(a).state.bots["g-a-tutor"]).toMatchObject(later);
    expect(a.bots.get("tutor")!.changes).toMatchObject(later);
    expect(b.bots.get("b-bot-1")!.changes).toMatchObject(later);
    expect([...publish(a), ...publish(b)]).toEqual([]);
  });

  it.each([{ model: "z" }, { effort: "medium" }])("completes a later 1.0.357 pick from its own checkpoint (%j)", (change) => {
    const initial = { instanceId: "one", model: "x", effort: "high", modelMode: "pinned" };
    const seed = operation({ changes: initial });
    const first = operation({ operationId: "first", deviceId: "a", recordedAt: seed.recordedAt + 1, baseCheckpoint: seed.operationId,
      changes: { instanceId: "two", model: "y", effort: "low", modelMode: "automatic", modelPickId: "a".repeat(32) } });
    const last = operation({ operationId: "last", deviceId: "b", recordedAt: seed.recordedAt + 2, baseCheckpoint: seed.operationId,
      changes: { ...change, modelPickId: "b".repeat(32) } });
    const state = applySyncOperations(emptyProfileSyncState(), [last, first, seed]);
    expect(state.bots["bot-1"]).toMatchObject({ ...initial, ...change, modelPickId: "b".repeat(32) });
  });

  it("follows a color edit's checkpoint when an earlier model was still in transit", () => {
    const seed = operation({ changes: { instanceId: "one", model: "x", effort: "high" } });
    const first = operation({ operationId: "first", deviceId: "a", recordedAt: seed.recordedAt + 1, baseCheckpoint: seed.operationId,
      changes: { instanceId: "two", model: "y", effort: "low", modelMode: null, modelPickId: "a".repeat(32) } });
    const color = operation({ operationId: "color", deviceId: "c", recordedAt: seed.recordedAt + 2, baseCheckpoint: seed.operationId, changes: { color: "red" } });
    const last = operation({ operationId: "last", deviceId: "b", recordedAt: seed.recordedAt + 3, baseCheckpoint: color.operationId,
      changes: { effort: "medium", modelPickId: "b".repeat(32) } });
    const state = applySyncOperations(emptyProfileSyncState(), [last, first, color, seed]);
    expect(state.bots["bot-1"]).toMatchObject({ instanceId: "one", model: "x", effort: "medium", color: "red" });
  });

  it("orders simultaneous publication stamps by the time of the two picks", () => {
    const first = operation({ operationId: "first", deviceId: "b", changes: { instanceId: "two", model: "y", modelPickId: "01999000000170008000000000000000" } });
    const last = operation({ operationId: "last", deviceId: "a", changes: { instanceId: "one", model: "z", modelPickId: "01999000000270008000000000000000" } });
    const state = applySyncOperations(emptyProfileSyncState(), [last, first]);
    expect(state.bots["bot-1"]).toMatchObject({ instanceId: "one", model: "z" });
  });

  it("keeps an unpublished pick whole when a different AI arrives first", () => {
    const a = device("a");
    const b = device("b");
    const pick = { instanceId: "one", model: "x", modelMode: "pinned", effort: null, modelPickId: "0".repeat(32) };
    a.bots.set("tutor", { name: "Tutor", changes: { name: "Tutor", ...pick } });
    publish(a);
    importInto(b);
    Object.assign(a.bots.get("tutor")!.changes, { instanceId: "two", model: "y", effort: "low", modelPickId: "a".repeat(32) });
    publish(a);
    Object.assign(b.bots.get("b-bot-1")!.changes, { model: "z", modelPickId: "b".repeat(32) });
    expect(importInto(b).bots[0]!.apply).toEqual({});
    expect(publish(b)[0]!.changes).toMatchObject({ instanceId: "one", model: "z", effort: null });
  });

  it("keeps the picture with its crop when one PC changes only the crop", () => {
    const a = device("a");
    const b = device("b");
    a.bots.set("tutor", { name: "Tutor", changes: { name: "Tutor", avatarAsset: "assets/first.png", avatarCrop: "square" } });
    publish(a);
    importInto(b);
    a.bots.get("tutor")!.changes.avatarAsset = "assets/second.png";
    b.bots.get("b-bot-1")!.changes.avatarCrop = "circle";
    publish(a);
    expect(importInto(b).bots[0]!.apply).toEqual({});
    expect(publish(b)[0]!.changes).toEqual({ avatarAsset: "assets/first.png", avatarCrop: "circle" });
  });

  it("takes a newer picture when the old attachment and its shared copy are gone", () => {
    const a = device("a");
    const b = device("b");
    const picture = { avatarAsset: "assets/new.png", avatarCrop: "circle" };
    a.bots.set("tutor", { name: "Tutor", changes: { name: "Tutor", avatarAsset: "assets/old.png", avatarCrop: "square" } });
    publish(a);
    importInto(b);
    Object.assign(a.bots.get("tutor")!.changes, picture);
    publish(a);
    b.bots.get("b-bot-1")!.changes = { name: "Tutor" };
    expect(importInto(b).bots[0]!.apply).toEqual(picture);
    expect(publish(b)).toEqual([]);
  });

  it("leaves the local pick alone without echoing it when this PC lacks the AI", () => {
    const current = { instanceId: "one", model: "x" };
    const local = { ...current, modelPickId: "a".repeat(32) };
    const remote = { instanceId: "two", model: "y", modelPickId: "b".repeat(32) };
    const synced = {};
    expect(syncedModelPatch({ modelSelection: current, modelPickId: local.modelPickId }, remote, () => false, () => undefined)).toEqual({});
    markImported(synced, "bot", "tutor", remote, remote, local);
    expect(unsyncedChanges(synced, [{ entity: "bot", entityId: "tutor", changes: local }])).toEqual([]);
  });

  it("keeps the rest of an invalid pick local with its refused field", () => {
    const synced = { "bot:tutor:name": syncValueHash("Tutor") };
    const changes = { name: "Coach", instanceId: "two", model: "x".repeat(161), modelPickId: "b".repeat(32) };
    expect(publishableSyncChanges(synced, { entity: "bot", entityId: "tutor", changes }).changes).toEqual({ name: "Coach" });
  });

  it("merges a partial pick against the shared model and accepts older PCs' model changes", () => {
    const shared = { instanceId: "first", model: "one" };
    const bot = { modelSelection: { instanceId: "second", model: "two" }, usageMove: { shared } };
    const apply = (changes: Parameters<typeof syncedModelPatch>[1]) =>
      syncedModelPatch(bot, changes, (_, model) => model !== "missing", () => undefined);
    expect(apply({ title: "Updated" })).toEqual({});
    expect(apply({ model: "missing" })).toEqual({});
    expect(apply({ effort: "high" })).toStrictEqual({ modelSelection: { ...shared, effort: "high" }, usageMove: undefined });
    const older = { instanceId: "third", model: "three" };
    expect(apply(older)).toStrictEqual({ modelSelection: older, usageMove: undefined });
  });

  it("applies a remote effort change without reverting a pending local model edit", () => {
    const a = device("a");
    const b = device("b");
    a.bots.set("tutor", { name: "Tutor", changes: { name: "Tutor", instanceId: "claude", model: "old-model", effort: null } });
    publish(a);
    importInto(b);
    a.bots.get("tutor")!.changes.effort = "high";
    publish(a);
    b.bots.get("b-bot-1")!.changes.model = "new-local-model";
    const { apply } = planFor(b).plan.bots[0]!;
    expect(apply).toEqual({ effort: "high" });
    const current = { instanceId: "claude", model: "new-local-model" };
    expect(mergeSyncedModelSelection(current, apply, () => true)).toEqual({ ...current, effort: "high" });
    expect(mergeSyncedModelSelection(current, { model: "unknown" }, (_instance, model) => model !== "unknown")).toBe(current);
  });

  it.each(["ultra", "persistent"] as const)("imports saved Codex %s at Max", (effort) => {
    const current = { instanceId: "codex", model: "gpt-6.3-astra" };
    expect(mergeSyncedModelSelection(current, { effort }, () => true, () => "codex")).toEqual({ ...current, effort: "max" });
    expect(mergeSyncedModelSelection({ ...current, effort }, {}, () => true, () => "codex")).toEqual({ ...current, effort: "max" });
  });

  it("moves a synced openai:: pick to its replacement and keeps another provider's", () => {
    const current = { instanceId: "codex", model: "gpt-6.1-terra" };
    const offered = ["gpt-6.2-sol", "gpt-6.1-terra", "omlx::gpt-5.4"];
    const offers = (_instance: string, model: string) => offered.includes(model);
    const driverKind = () => "codex";
    expect(mergeSyncedModelSelection(current, { model: "openai::gpt-5.4" }, offers, driverKind)).toEqual({ ...current, model: "gpt-6.2-sol" });
    expect(mergeSyncedModelSelection(current, { model: "omlx::gpt-5.4" }, offers, driverKind)).toEqual({ ...current, model: "omlx::gpt-5.4" });
  });

  it.each([
    { instanceId: "", model: "" },
    { instanceId: "codex", model: "gpt-6.2-sol", mode: "automatic" as const },
  ])("imports the portable pinned Astra pick over $model on a capable peer", (current) => {
    const apply = { instanceId: "codex", model: "gpt-6.2-astra", effort: "high", modelMode: "pinned" };
    const offers = (_id: string, model: string) => ["gpt-6.2-astra", "gpt-6.3-astra", "gpt-6.2-sol"].includes(model);
    expect(mergeSyncedModelSelection(current, apply, offers, () => "codex"))
      .toEqual({ instanceId: "codex", model: "gpt-6.3-astra", effort: "high", mode: "pinned" });
  });

  it("keeps the Astra sync ID stable across the upgrade and leaves custom models alone", () => {
    expect(portableSyncModel("codex", "gpt-6.2-astra")).toBe("gpt-6.2-astra");
    expect(portableSyncModel("codex", "openai::gpt-6.3-astra")).toBe("gpt-6.2-astra");
    expect(portableSyncModel("codex", "omlx::gpt-6.3-astra")).toBe("omlx::gpt-6.3-astra");
    expect(portableSyncModel("boxAgent", "gpt-6.3-astra")).toBe("gpt-6.3-astra");
  });

  it("imports retired Codex picks when the configured OpenAI replacement is the only offer", async () => {
    const home = mkdtempSync(join(tmpdir(), "orbit-profile-sync-codex-"));
    roots.push(home);
    const codexHome = join(home, ".codex");
    mkdirSync(codexHome);
    writeFileSync(join(codexHome, "config.toml"), 'model_provider = "openai"\nmodel = "gpt-5.4"\n');
    writeFileSync(join(codexHome, "local.config.toml"), 'model_provider = "omlx"\nmodel = "gpt-5.4"\n');
    const cli = fileURLToPath(new URL("./testing/fake-codex-app-server.ts", import.meta.url));
    const pages = [{ nextCursor: null, data: [{ id: "gpt-6.1-terra", displayName: "GPT-6.1 Terra", isDefault: true }] }];
    const catalog = await readCodexModelCatalog({ HOME: home, PATH: process.env.PATH, FAKE_CODEX_MODEL_PAGES: JSON.stringify(pages) }, fetch, cli);
    const current = { instanceId: "codex", model: "gpt-6.1-terra", effort: "high" } as const;
    const offers = (_instanceId: string, model: string) => catalog.options.some((option) => option.id === model);
    const driverKind = () => "codex";
    expect(offers("codex", "gpt-6.2-sol")).toBe(false);
    expect(offers("codex", "openai::gpt-6.2-sol")).toBe(true);
    for (const model of ["openai::gpt-5.4", "gpt-5.4"]) {
      expect(mergeSyncedModelSelection(current, { model }, offers, driverKind)).toEqual({ ...current, model: "openai::gpt-6.2-sol" });
    }
    expect(catalog.options).toContainEqual({ id: "openai::gpt-6.2-sol", label: "GPT-6.2 Sol", custom: true });
    const bareOffers = (_instanceId: string, model: string) => model === "gpt-6.2-sol";
    expect(mergeSyncedModelSelection(current, { model: "openai::gpt-6.2-sol" }, bareOffers, driverKind)).toEqual({ ...current, model: "gpt-6.2-sol" });
    expect(mergeSyncedModelSelection(current, { model: "omlx::gpt-5.4" }, offers, driverKind)).toEqual({ ...current, model: "omlx::gpt-5.4" });
    expect(mergeSyncedModelSelection(current, { model: "omlx::gpt-6.2-sol" }, bareOffers, driverKind)).toBe(current);
  });

  it.each([
    ["claude-opus-4-6-thinking", "gemini-4-neon-high"],
    ["claude-sonnet-4-6", "gemini-4-neon-high"],
    ["gpt-oss-120b-medium", "gemini-4-neon-high"],
  ])("imports a bot synced on retired agy model %s on %s, effort kept", (from, to) => {
    const current = { instanceId: "antigravity", model: "gemini-4-carbon-high" };
    expect(mergeSyncedModelSelection(current, { model: from, effort: "high" }, () => true, () => "antigravityAgent")).toEqual({ ...current, model: to, effort: "high" });
  });

  it("leaves default effort, mode and peer approval out of ops so 1.0.60 can read them", () => {
    const a = device("a");
    const tutor = { name: "Tutor", changes: { name: "Tutor", model: "opus", effort: null, modelMode: null, approvePeerComms: false } as Record<string, unknown> };
    a.bots.set("tutor", tutor);
    expect(publish(a)[0]!.changes).toEqual({ name: "Tutor", model: "opus" });
    expect(publish(a)).toEqual([]);
    tutor.changes.effort = "high";
    expect(publish(a)[0]!.changes).toEqual({ effort: "high" });
    tutor.changes.effort = null;
    expect(publish(a)[0]!.changes).toEqual({ effort: null });
  });

  it("leaves an unset auto notes switch out of every op", () => {
    const a = device("a");
    const tutor = { name: "Tutor", changes: { name: "Tutor", approvePeerComms: false, memoryNotes: null } as Record<string, unknown> };
    a.bots.set("tutor", tutor);
    expect(publish(a).map((op) => op.changes)).toEqual([{ name: "Tutor" }]);
    tutor.changes.name = "Coach";
    expect(publish(a).map((op) => op.changes)).toEqual([{ name: "Coach" }]);
  });

  it("publishes a flipped auto notes switch in its own op, apart from a rename in the same pass", () => {
    const a = device("a");
    const tutor = { name: "Tutor", changes: { name: "Tutor", memoryNotes: null } as Record<string, unknown> };
    a.bots.set("tutor", tutor);
    publish(a);
    tutor.changes.name = "Coach";
    tutor.changes.memoryNotes = false;
    expect(publish(a).map((op) => op.changes)).toEqual([{ name: "Coach" }, { memoryNotes: false }]);
  });

  it.each([
    { scenario: "a notes-only flip", fresh: false, changes: { memoryNotes: false } },
    { scenario: "a flip and rename", fresh: false, changes: { name: "Coach", memoryNotes: false } },
    { scenario: "a new bot", fresh: true, changes: { name: "Coach", color: "blue", model: "opus", memoryNotes: true } },
  ])("keeps $scenario out of legacy JSON scans", ({ fresh, changes }) => {
    const folder = mkdtempSync(join(tmpdir(), "orbit-profile-sync-notes-legacy-"));
    roots.push(folder);
    const a = device("a");
    const tutor = { name: "Tutor", changes: { name: "Tutor", memoryNotes: null } as Record<string, unknown> };
    a.bots.set("tutor", tutor);
    if (!fresh) for (const op of publish(a)) writeSyncOperation(folder, op);
    Object.assign(tutor.changes, changes);
    for (const op of publish(a)) writeSyncOperation(folder, op);
    const legacy = readdirSync(join(folder, "changes")).filter((name) => name.endsWith(".json"))
      .map((name) => parseSyncOperationText(readFileSync(join(folder, "changes", name), "utf8")));
    expect(legacy.every((op) => !("memoryNotes" in (op.changes ?? {})))).toBe(true);
    const oldBot = applySyncOperations(emptyProfileSyncState(), legacy).bots["g-a-tutor"]!;
    const { memoryNotes, ...rest } = tutor.changes;
    expect(oldBot).toMatchObject(rest);
    expect(oldBot.memoryNotes).toBeUndefined();
    const read = readSyncOperations(folder);
    expect(read.invalidFiles).toEqual([]);
    expect(read.operations.filter((op) => "memoryNotes" in (op.changes ?? {})).map((op) => op.changes)).toEqual([{ memoryNotes }]);
    expect(applySyncOperations(emptyProfileSyncState(), read.operations).bots["g-a-tutor"]).toMatchObject(tutor.changes);
    expect(publish(a)).toEqual([]);
  });

  it("publishes the other fields when sync refuses one, and warns once per value", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const synced = { "bot:g-a-tutor:name": syncValueHash("Tutor") };
    const item = { entity: "bot" as const, entityId: "g-a-tutor", changes: { name: "Coach", color: "red", sectionId: "work", description: "D".repeat(5_000) } };
    expect(publishableSyncChanges(synced, item).changes).toEqual({ name: "Coach", color: "red", sectionId: "work" });
    expect(publishableSyncChanges(synced, item).changes).toEqual({ name: "Coach", color: "red", sectionId: "work" });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("holds a bot never published back whole while sync refuses its Instructions", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const item = { entity: "bot" as const, entityId: "g-a-new", changes: { name: "New", title: "", description: "N".repeat(5_000), color: "red" } };
    expect(ownOpSyncChanges(publishableSyncChanges({}, item))).toEqual([]);
    warn.mockRestore();
  });

  it("applies an auto notes op a 1.0.184 scan skipped once this build reads the same file", () => {
    const folder = mkdtempSync(join(tmpdir(), "orbit-profile-sync-notes-"));
    roots.push(folder);
    const a = device("a");
    const b = device("b");
    const tutor = { name: "Tutor", changes: { name: "Tutor", memoryNotes: null } as Record<string, unknown> };
    a.bots.set("tutor", tutor);
    publish(a);
    // b ran 1.0.184: it knows the bot but never synced memoryNotes
    importInto(b);
    tutor.changes.name = "Coach";
    tutor.changes.memoryNotes = false;
    for (const op of publish(a)) writeSyncOperation(folder, op);
    const local = b.bots.get("b-bot-1")!;
    local.changes.memoryNotes = null;
    const seen = { signature: "log", invalid: true, missingAssets: [] };
    expect(profileImportDue(seen, "log", folder)).toBe(true);
    const read = readSyncOperations(folder);
    expect(read.invalidFiles).toEqual([]);
    expect(read.operations.map((op) => op.changes)).toEqual([{ name: "Coach" }, { memoryNotes: false }]);
    expect(publish(b)).toEqual([]);
    importInto(b);
    expect(local.changes).toMatchObject({ name: "Coach", memoryNotes: false });
    expect(publish(b)).toEqual([]);
  });

  it.each([
    { scenario: "a notes path set later", fresh: false },
    { scenario: "a new bot with a notes path", fresh: true },
  ])("keeps $scenario from a 1.0.185 reader, whose re-publish keeps it", ({ fresh }) => {
    const folder = mkdtempSync(join(tmpdir(), "orbit-profile-sync-paths-"));
    roots.push(folder);
    const a = device("a");
    const notes = "C:\\vault\\Orbit\\BRAIN.md";
    const tutor = { name: "Tutor", changes: { name: "Tutor", memoryNotes: null, projectNotes: fresh ? notes : null } as Record<string, unknown> };
    a.bots.set("tutor", tutor);
    for (const op of publish(a)) writeSyncOperation(folder, op);
    tutor.changes.projectNotes = notes;
    for (const op of publish(a)) writeSyncOperation(folder, op);
    const names = readdirSync(join(folder, "changes"));
    expect(names.filter((name) => name.endsWith(".paths"))).toHaveLength(1);
    // 1.0.185 scans .json and .notes, and its strict bot schema has no projectNotes
    const base = names.filter((name) => /\.(?:json|notes)$/.test(name))
      .map((name) => parseSyncOperationText(readFileSync(join(folder, "changes", name), "utf8")));
    expect(base.every((op) => !("projectNotes" in (op.changes ?? {})))).toBe(true);
    const baseState = applySyncOperations(emptyProfileSyncState(), base);
    expect(baseState.bots["g-a-tutor"]).toMatchObject({ name: "Tutor" });
    expect(baseState.bots["g-a-tutor"]?.projectNotes).toBeUndefined();
    expect(baseState.conflicts).toEqual([]);
    // the base PC renames the bot and re-publishes the only fields it knows
    writeSyncOperation(folder, createSyncOperation({
      operationId: "base-rename", deviceId: "b", sequence: 1, recordedAt: clock++, baseCheckpoint: baseState.checkpoint,
      entity: "bot", entityId: "g-a-tutor", changes: { name: "Coach", memoryNotes: null },
    }));
    const read = readSyncOperations(folder);
    expect(read.invalidFiles).toEqual([]);
    const state = applySyncOperations(emptyProfileSyncState(), read.operations);
    expect(state.bots["g-a-tutor"]).toMatchObject({ name: "Coach", projectNotes: notes });
    expect(state.conflicts).toEqual([]);
    expect(publish(a)).toEqual([]);
  });

  it.each([
    [false, "icon-36", "style"], [true, "icon-36", "style"], [false, "icon-49", "style"], [true, "icon-49", "style"],
    [false, "icon-59", "look"], [true, "icon-68", "look"],
  ])("isolates extended avatars from older readers (new bot: %s, style: %s)", (fresh, mascotStyle, ending) => {
    const folder = mkdtempSync(join(tmpdir(), "orbit-profile-sync-style-"));
    roots.push(folder);
    const a = device("a");
    const tutor = { name: "Tutor", changes: { name: "Tutor", color: "white", mascotStyle: "icon-31" } };
    a.bots.set("tutor", tutor);
    if (!fresh) for (const op of publish(a)) writeSyncOperation(folder, op);
    const signature = syncOperationsSignature(folder);
    Object.assign(tutor.changes, { name: "Coach", color: "blue", mascotStyle });
    for (const op of publish(a)) writeSyncOperation(folder, op);
    expect(syncOperationsSignature(folder)).not.toBe(signature);
    const names = readdirSync(join(folder, "changes"));
    const invalidFiles: string[] = [];
    const older = ending === "style" ? /\.(?:json|notes|paths|pin)$/ : /\.(?:json|notes|paths|pin|style|trash|archive|room|photo)$/;
    const base = names.filter((name) => older.test(name)).flatMap((name) => {
      try {
        const op = parseSyncOperationText(readFileSync(join(folder, "changes", name), "utf8"));
        if (op.changes?.mascotStyle === mascotStyle) throw new Error("Unknown avatar id");
        return [op];
      } catch {
        invalidFiles.push(name);
        return [];
      }
    });
    expect(invalidFiles).toEqual([]);
    expect(applySyncOperations(emptyProfileSyncState(), base).bots["g-a-tutor"]).toMatchObject({ name: "Coach", color: "blue" });
    expect(names.filter((name) => name.endsWith(`.${ending}`))).toHaveLength(1);
    const read = readSyncOperations(folder);
    expect(read.invalidFiles).toEqual([]);
    expect(read.operations.filter((op) => op.changes?.mascotStyle === mascotStyle).map((op) => op.changes)).toEqual([{ mascotStyle }]);
    const state = applySyncOperations(emptyProfileSyncState(), read.operations);
    expect(state.bots["g-a-tutor"]).toMatchObject(tutor.changes);
    expect(state.conflicts).toEqual([]);
    expect(publish(a)).toEqual([]);
  });

  it("retries an avatar whose asset lands after its op and keeps the local base until then", () => {
    const folder = mkdtempSync(join(tmpdir(), "orbit-profile-sync-avatar-late-"));
    roots.push(folder);
    const a = device("a");
    const b = device("b");
    a.bots.set("tutor", { name: "Tutor", changes: { name: "Tutor", avatarAsset: null } });
    publish(a);
    importInto(b);
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x07]);
    const avatarAsset = writeSyncAvatarAsset(folder, bytes, "png");
    unlinkSync(join(folder, avatarAsset));
    a.bots.get("tutor")!.changes.avatarAsset = avatarAsset;
    publish(a);
    const local = b.bots.get("b-bot-1")!;
    const importAvatar = () => {
      const { state, plan } = planFor(b);
      const { apply } = plan.bots[0]!;
      const asset = "avatarAsset" in apply ? readSyncAvatarAsset(folder, apply.avatarAsset) : null;
      if (asset) local.changes.avatarAsset = apply.avatarAsset;
      markImported(b.synced, "bot", "g-a-tutor", state.bots["g-a-tutor"]!, apply, local.changes);
      return asset ? [] : [avatarAsset];
    };
    const seen = { signature: "log", invalid: false, missingAssets: importAvatar() };
    expect(local.changes.avatarAsset).toBeNull();
    expect(publish(b)).toEqual([]);
    expect(profileImportDue(seen, "log", folder)).toBe(false);
    writeSyncAvatarAsset(folder, bytes, "png");
    expect(profileImportDue(seen, "log", folder)).toBe(true);
    expect(importAvatar()).toEqual([]);
    expect(local.changes.avatarAsset).toBe(avatarAsset);
    expect(publish(b)).toEqual([]);
  });

  it("keeps an independently made same-named bot separate from a remote one", () => {
    const a = device("a");
    const b = device("b");
    a.bots.set("tutor", { name: "Tutor", changes: { name: "Tutor", description: "Python" } });
    b.bots.set("tutor", { name: "Tutor", changes: { name: "Tutor", description: "Spanish" } });
    publish(a);
    expect(importInto(b).bots).toMatchObject([{ globalId: "g-a-tutor", localId: null }]);
    expect(b.bots.get("tutor")!.changes.description).toBe("Spanish");
    expect(b.bots.size).toBe(2);
    expect(publish(b)).toMatchObject([{ entityId: "g-b-tutor", changes: { description: "Spanish" } }]);
  });

  it("brings bots lost with bots.json back under the same ids", () => {
    const a = device("a");
    const b = device("b");
    a.bots.set("tutor", { name: "Tutor", changes: { name: "Tutor", color: "blue", model: "opus" } });
    a.bots.set("coder", { name: "Coder", changes: { name: "Coder", color: "green" } });
    publish(a);
    importInto(b);
    // b's own op: a normal import never applies it back
    b.bots.get("b-bot-1")!.changes.title = "Teacher";
    publish(b);
    const kept = structuredClone({ bots: Object.fromEntries(b.bots), botMap: b.botMap });
    b.bots.clear();
    importInto(b, { restore: true });
    expect(Object.fromEntries(b.bots)).toEqual(kept.bots);
    expect(b.botMap).toEqual(kept.botMap);
    expect(publish(b)).toEqual([]);
    expect(importInto(b, { restore: true }).bots.map((item) => item.apply)).toEqual([{}, {}]);
    expect(b.bots.size).toBe(2);
  });

  it("does not bring back a lost bot whose delete has not published yet", () => {
    const a = device("a");
    const b = device("b");
    a.bots.set("tutor", { name: "Tutor", changes: { name: "Tutor" } });
    a.bots.set("coder", { name: "Coder", changes: { name: "Coder" } });
    publish(a);
    importInto(b);
    const coder = localIdForSyncId(b.botMap, "g-a-coder")!;
    b.bots.clear();
    importInto(b, { restore: true, pendingBotDeletes: ["g-a-coder"] });
    expect([...b.bots.values()].map((bot) => bot.changes.name)).toEqual(["Tutor"]);
    expect(botDeletesToPublish(b.botMap, new Set(b.bots.keys()), ["g-a-coder"]).publish).toEqual([[coder, "g-a-coder"]]);
  });

  it("does not bring back a lost bot another device deleted", () => {
    const a = device("a");
    const b = device("b");
    a.bots.set("tutor", { name: "Tutor", changes: { name: "Tutor" } });
    a.bots.set("coder", { name: "Coder", changes: { name: "Coder" } });
    publish(a);
    importInto(b);
    b.bots.clear();
    a.bots.delete("coder");
    publish(a);
    importInto(b, { restore: true });
    expect([...b.bots.values()].map((bot) => bot.changes.name)).toEqual(["Tutor"]);
  });

  it("takes the shared order whole when it brings a lost bot back", () => {
    const state = applySyncOperations(emptyProfileSyncState(), [
      operation({ operationId: "bot", deviceId: "b", entityId: "g-tutor", changes: { name: "Tutor" } }),
      operation({ operationId: "order", deviceId: "b", sequence: 2, entity: "order", entityId: "workspace", changes: { sectionOrder: [], itemOrder: { "": ["g-tutor"] } } }),
    ]);
    const input = { state, deviceId: "b", workspaceId: "workspace", synced: {}, botMap: { tutor: "g-tutor" }, local: [], localOrder: {} };
    expect(planProfileImport(input).order).toEqual({});
    expect(planProfileImport({ ...input, restore: true }).order).toEqual({ sectionOrder: [], itemOrder: { "": ["g-tutor"] } });
  });

  it("changes nothing on a device that still has every bot", () => {
    const a = device("a");
    const b = device("b");
    a.bots.set("tutor", { name: "Tutor", changes: { name: "Tutor", color: "blue" } });
    publish(a);
    importInto(b);
    b.bots.get("b-bot-1")!.changes.title = "Teacher";
    publish(b);
    const kept = structuredClone({ bots: Object.fromEntries(b.bots), botMap: b.botMap, synced: b.synced });
    const plan = importInto(b, { restore: true });
    expect(plan.bots).toEqual([{ globalId: "g-a-tutor", localId: "b-bot-1", apply: {} }]);
    expect(plan.order).toEqual({});
    expect({ bots: Object.fromEntries(b.bots), botMap: b.botMap, synced: b.synced }).toEqual(kept);
    expect(publish(b)).toEqual([]);
  });
});

describe("bot delete publishing", () => {
  it("publishes nothing for a mapped bot that is missing but was not deleted", () => {
    const plan = botDeletesToPublish({ "local-1": "global-1", "local-2": "global-2" }, new Set(), []);
    expect(plan.publish).toEqual([]);
    expect(plan.missing).toBe(2);
  });

  it("publishes exactly one delete for an explicit delete and clears it", () => {
    const plan = botDeletesToPublish(
      { "local-1": "global-1", "local-2": "global-2", "local-3": "global-3" },
      new Set(["local-3"]),
      ["global-1"],
    );
    expect(plan.publish).toEqual([["local-1", "global-1"]]);
    expect(plan.missing).toBe(1);
    expect(plan.pendingBotDeletes).toEqual([]);
  });

  it("keeps a pending delete while its bot is still live", () => {
    const plan = botDeletesToPublish({ "local-1": "global-1" }, new Set(["local-1"]), ["global-1", "global-gone"]);
    expect(plan.publish).toEqual([]);
    expect(plan.missing).toBe(0);
    expect(plan.pendingBotDeletes).toEqual(["global-1"]);
  });

  it("drops a remotely deleted bot so it is not counted as missing", () => {
    const botMap = { "local-1": "global-1", "local-2": "global-2" };
    const synced = { "bot:global-1:name": "hash", "bot:global-2:name": "hash" };
    dropSyncedBot(botMap, synced, "local-1", "global-1");
    expect(botMap).toEqual({ "local-2": "global-2" });
    expect(synced).toEqual({ "bot:global-2:name": "hash" });
    const plan = botDeletesToPublish(botMap, new Set(["local-2"]), []);
    expect(plan.publish).toEqual([]);
    expect(plan.missing).toBe(0);
  });
});

describe("message pin sync", () => {
  type Bot = { name: string; pinnedMessageId?: string };
  let clock = 1_700_000_000_000;
  const portable = (bot: Bot) => ({ name: bot.name, pinnedMessageId: bot.pinnedMessageId ?? null });

  // index.ts publishProfileChanges and importProfileChanges, name and pin only
  function pc(id: string, folder: string) {
    const dataDir = mkdtempSync(join(tmpdir(), `orbit-profile-sync-pin-${id}-`));
    roots.push(dataDir);
    saveProfileSyncSettings(dataDir, { ...loadProfileSyncSettings(dataDir), deviceId: id });
    const bots = new Map<string, Bot>();
    const publish = () => {
      const settings = loadProfileSyncSettings(dataDir);
      const changed = unsyncedChanges(settings.syncedHashes, [...bots].map(([localId, bot]) => ({
        entity: "bot" as const, entityId: (settings.botMap[localId] ??= `g-${id}-${localId}`), changes: portable(bot),
      })));
      for (const item of changed.flatMap((unsynced) => ownOpSyncChanges(compatibleSyncChanges(settings.syncedHashes, unsynced)))) {
        const sequence = settings.nextSequence++;
        try {
          writeSyncOperation(folder, createSyncOperation({ ...item, operationId: `${id}-${sequence}`, deviceId: id, sequence, recordedAt: clock++ }));
        } catch {
          continue;
        }
        markSynced(settings.syncedHashes, item);
      }
      saveProfileSyncSettings(dataDir, settings);
    };
    const importAll = () => {
      const settings = loadProfileSyncSettings(dataDir);
      const state = applySyncOperations(emptyProfileSyncState(), readSyncOperations(folder).operations);
      const plan = planProfileImport({
        state, deviceId: id, workspaceId: settings.workspaceId, synced: settings.syncedHashes, botMap: settings.botMap,
        local: [...bots].map(([localId, bot]) => ({ id: localId, name: bot.name, changes: portable(bot) })), localOrder: {},
      });
      for (const item of plan.bots) {
        const remote = state.bots[item.globalId]!;
        const localId = item.localId ?? `${id}-${item.globalId}`;
        const bot = bots.get(localId) ?? { name: String(remote.name) };
        if ("name" in item.apply) bot.name = String(item.apply.name);
        if ("pinnedMessageId" in item.apply) bot.pinnedMessageId = typeof item.apply.pinnedMessageId === "string" ? item.apply.pinnedMessageId : undefined;
        bots.set(localId, bot);
        bindSyncId(settings.botMap, localId, item.globalId);
        markImported(settings.syncedHashes, "bot", item.globalId, remote, item.apply, portable(bot));
        if (!item.localId) markSynced(settings.syncedHashes, { entity: "bot", entityId: item.globalId, changes: Object.fromEntries(Object.entries(portable(bot)).filter(([field]) => !(field in remote))) });
      }
      saveProfileSyncSettings(dataDir, settings);
    };
    return { publish, importAll, bot: () => [...bots.values()][0]! };
  }

  // both PCs already share Tutor from an op an older build wrote
  function pair() {
    const folder = mkdtempSync(join(tmpdir(), "orbit-profile-sync-pin-"));
    roots.push(folder);
    writeSyncOperation(folder, operation({ operationId: "old-tutor", deviceId: "old", entityId: "g-tutor", recordedAt: clock++, changes: { name: "Tutor" } }));
    const a = pc("a", folder);
    const b = pc("b", folder);
    a.importAll();
    b.importAll();
    return { folder, a, b };
  }

  it("carries a pin and its unpin to the other PC", () => {
    const { folder, a, b } = pair();
    a.bot().pinnedMessageId = "msg-1";
    a.publish();
    b.importAll();
    expect(b.bot().pinnedMessageId).toBe("msg-1");
    delete a.bot().pinnedMessageId;
    a.publish();
    b.importAll();
    expect(b.bot().pinnedMessageId).toBeUndefined();
    const log = readdirSync(join(folder, "changes"));
    b.publish();
    a.importAll();
    a.publish();
    expect(readdirSync(join(folder, "changes"))).toEqual(log);
  });

  it("keeps a pin out of the files a 1.0.200 PC reads, apart from a rename in the same pass", () => {
    const { folder, a } = pair();
    Object.assign(a.bot(), { name: "Coach", pinnedMessageId: "msg-1" });
    a.publish();
    const names = readdirSync(join(folder, "changes"));
    expect(names.filter((name) => name.endsWith(".pin"))).toHaveLength(1);
    // 1.0.200 scans .json, .notes and .paths, and its strict bot schema has no pinnedMessageId
    const base = names.filter((name) => /\.(?:json|notes|paths)$/.test(name))
      .map((name) => parseSyncOperationText(readFileSync(join(folder, "changes", name), "utf8")));
    expect(base.every((op) => !("pinnedMessageId" in (op.changes ?? {})))).toBe(true);
    const baseState = applySyncOperations(emptyProfileSyncState(), base);
    expect(baseState.bots["g-tutor"]).toMatchObject({ name: "Coach" });
    // the 1.0.200 PC renames the bot and re-publishes the only fields it knows
    writeSyncOperation(folder, createSyncOperation({
      operationId: "base-rename", deviceId: "old", sequence: 2, recordedAt: clock++, baseCheckpoint: baseState.checkpoint,
      entity: "bot", entityId: "g-tutor", changes: { name: "Mentor" },
    }));
    const read = readSyncOperations(folder);
    expect(read.invalidFiles).toEqual([]);
    expect(applySyncOperations(emptyProfileSyncState(), read.operations).bots["g-tutor"]).toMatchObject({ name: "Mentor", pinnedMessageId: "msg-1" });
  });

  it("settles pins made on both PCs at once on the later one, like any other field", () => {
    const { a, b } = pair();
    a.bot().pinnedMessageId = "msg-a";
    b.bot().pinnedMessageId = "msg-b";
    a.publish();
    b.publish();
    a.importAll();
    b.importAll();
    expect([a.bot().pinnedMessageId, b.bot().pinnedMessageId]).toEqual(["msg-b", "msg-b"]);
  });
});

it("sends a model pick, and a picture with its crop, in one change beside a field a fast clock touched", () => {
  const pick = { instanceId: "claude", model: "opus", modelPickId: "a".repeat(32) };
  const picture = { avatarAsset: "assets/a.png", avatarCrop: "mascot" };
  const item = { entity: "bot" as const, entityId: "g-tutor", changes: { ...pick, ...picture, description: "New" } };
  const stamps = { "bot:g-tutor:model": 9_000, "bot:g-tutor:avatarAsset": 7_000 };
  expect(changesByStamp(stamps, item, 1_000).map((change) => change.changes)).toEqual([pick, picture, { description: "New" }]);
  expect(changesByStamp({}, item, 1_000)).toEqual([item]);
});
