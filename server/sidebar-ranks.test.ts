import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { applySyncOperations, createSyncOperation, emptyProfileSyncState } from "./profile-sync.ts";
import { createSidebarRanks } from "./sidebar-ranks.ts";

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "sidebar-ranks-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

let sequence = 1;
const op = (deviceId: string, entityId: string, changes: Record<string, unknown>, recordedAt: number) => createSyncOperation({
  entity: "section", entityId, changes, operationId: randomUUID(), deviceId, sequence: sequence++, recordedAt,
});

it("keeps a real local section move over a peer's first seed", () => {
  const ranks = createSidebarRanks(dir, () => {});
  ranks.moveSection({ id: "unassigned", rank: "V000000S" });
  ranks.moveSection({ id: "section:Work", rank: "F" });
  const state = applySyncOperations(emptyProfileSyncState(), [
    op("A", "sec-1", { name: "Work", rank: "V000001S" }, 1),
    op("A", "unassigned", { rank: "V000002S" }, 1),
    op("B", "sec-2", { name: "Work", rank: "F" }, 5000),
  ]);
  ranks.importSections(state, { deviceId: "B", syncedHashes: {} });
  expect(ranks.ranks).toEqual({ unassigned: "V000002S", "section:Work": "F" });
});
