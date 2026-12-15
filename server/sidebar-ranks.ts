import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { isSeedRank, rankSchema, seedRankSchema } from "../shared/sidebar-rank.ts";
import { writeFileAtomic } from "./atomic.ts";
import { remoteFieldsToApply, type ProfileSyncSettings, type ProfileSyncState, type SyncEntityValues } from "./profile-sync.ts";
import type { GroupRecord, Store } from "./store.ts";

const sectionKey = z.string().regex(/^(unassigned|section:[\s\S]{1,60})$/);
const sectionRanksSchema = z.record(sectionKey, rankSchema);
const seedSchema = z.record(z.union([sectionKey, z.string().regex(/^(bot|group):[\w.-]{1,120}$/)]), seedRankSchema);
const sectionMove = z.object({ id: sectionKey, rank: rankSchema });

// Save the list once before announcing any of its rows.
export function seedRows<T extends { id: string; rank?: string }>(
  rows: T[], kind: string, ranks: Record<string, string>, save: () => void, announce: (row: T) => void,
) {
  const missing = rows.filter((row) => !row.rank && ranks[kind + row.id]);
  if (!missing.length) return;
  for (const row of missing) row.rank = ranks[kind + row.id];
  try {
    save();
  } catch (error) {
    for (const row of missing) delete row.rank;
    throw error;
  }
  missing.forEach(announce);
}

export function createSidebarRanks(dir: string, announce: (ranks: Record<string, string>) => void) {
  const file = join(dir, "section-ranks.json");
  const ranks: Record<string, string> = {};
  if (existsSync(file)) {
    try {
      Object.assign(ranks, sectionRanksSchema.parse(JSON.parse(readFileSync(file, "utf8"))));
    } catch {
      console.warn("Could not read section ranks");
    }
  }

  function save(changes: Record<string, string>) {
    if (!Object.keys(changes).some((id) => ranks[id] !== changes[id])) return;
    writeFileAtomic(file, JSON.stringify({ ...ranks, ...changes }), { mode: 0o600 });
    Object.assign(ranks, changes);
    announce(ranks);
  }

  return {
    ranks,
    seed(body: unknown, store: Store, onRoom: (group: GroupRecord, rank: string) => void) {
      const seed = seedSchema.safeParse(body);
      if (!seed.success) return false;
      store.seedRanks(seed.data, onRoom);
      save(Object.fromEntries(Object.entries(seed.data).filter(([id]) => sectionKey.safeParse(id).success && !ranks[id])));
      return true;
    },
    moveSection(body: unknown) {
      const patch = sectionMove.safeParse(body);
      if (!patch.success) return false;
      save({ [patch.data.id]: patch.data.rank });
      return true;
    },
    addToSections(sections: SyncEntityValues[], names: Iterable<string | undefined>, syncId: (name: string) => string | null) {
      // A section can lose its last member before a local reorder is published.
      for (const name of new Set(names)) {
        if (!name || !ranks["section:" + name]) continue;
        const id = syncId(name);
        if (id && !sections.some((section) => section.entityId === id)) sections.push({ entity: "section", entityId: id, changes: { name } });
      }
      for (const { changes } of sections) {
        const rank = ranks["section:" + changes.name];
        if (rank) changes.rank = rank;
      }
      if (ranks.unassigned) sections.push({ entity: "section", entityId: "unassigned", changes: { rank: ranks.unassigned } });
    },
    importSections(state: ProfileSyncState, { deviceId, syncedHashes }: Pick<ProfileSyncSettings, "deviceId" | "syncedHashes">) {
      const imported: Record<string, string> = {};
      for (const remote of Object.values(state.sections)) {
        if (!remote.rank || (!remote.name && remote.id !== "unassigned")) continue;
        const key = remote.id === "unassigned" ? "unassigned" : "section:" + remote.name;
        // Never synced here: a real local move publishes instead of taking a peer's value.
        if (ranks[key] && !isSeedRank(ranks[key]) && syncedHashes[`section:${remote.id}:rank`] === undefined) continue;
        const applied = remoteFieldsToApply(state, deviceId, syncedHashes, "section", remote.id,
          { rank: remote.rank }, { rank: ranks[key] });
        if (applied.rank) imported[key] = rankSchema.parse(applied.rank);
      }
      save(imported);
    },
  };
}
