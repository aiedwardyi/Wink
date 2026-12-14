import { joinedRoomIdOf } from "@/lib/team-rooms";
import { loadJoinedRoomLayout, saveJoinedRoomLayout, sidebarOrderFor, sidebarSeed } from "@/lib/sidebar-order";
import { loadExtraSections, loadSidebarOrder } from "@/lib/sidebar-preferences";
import { z } from "zod";
import { isSeedRank, rankSchema } from "../../shared/sidebar-rank";
import type { AppState, Action } from "./store-types";

type Rows = Pick<AppState, "bots" | "groups" | "sectionRanks" | "createdSections" | "sidebarHostId">;
const unsent = z.object({
  owner: z.string().startsWith("sidebar-"),
  fromSection: z.string().optional(),
  fromRank: rankSchema.nullable().optional(),
  queuedSameRank: z.boolean().optional(),
  move: z.object({ rank: rankSchema, section: z.string().max(60).optional() }),
});
type Saved = z.infer<typeof unsent>;
type Move = Saved["move"];
type Send = (path: string, init: RequestInit) => Promise<{ ok: boolean }>;

// A peer can drag the row back to its source section at a different rank.
function obsolete({ fromSection, fromRank, move, queuedSameRank }: Saved, row: Partial<Move>) {
  const section = row.section ?? "";
  if (fromSection !== undefined) {
    if (section !== fromSection) return true;
    // The first paint can assign a seed before the host has stored it.
    if (fromRank !== undefined && (row.rank ?? null) !== fromRank && !(row.rank === undefined && fromRank && isSeedRank(fromRank))) return true;
  }
  return row.rank === move.rank && (!queuedSameRank || section === move.section);
}

function remember(key: string, value?: string, ifOwner?: string) {
  try {
    if (ifOwner && JSON.parse(localStorage.getItem(key) ?? "null")?.owner !== ifOwner) return;
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch { /* The current tab still has its optimistic edits. */ }
}

/** Use the very same keys for the first paint, the seed and any early drags. */
export function initialRanks(rows: Rows, send?: Send): Rows {
  const marker = "sidebar.seed." + rows.sidebarHostId;
  try {
    if (send && localStorage.getItem(marker)) return rows;
  } catch { /* The host also checks for existing ranks. */ }
  const seed = sidebarSeed({ ...rows, createdSections: [...loadExtraSections(), ...rows.createdSections] }, loadSidebarOrder());
  const sectionRanks = { ...rows.sectionRanks };
  const layout = loadJoinedRoomLayout();
  let changed = false;
  for (const [key, rank] of Object.entries(seed)) {
    if (key.startsWith("group:joined:")) {
      const id = joinedRoomIdOf(key.slice(6))!;
      if (!layout[id]?.rank) {
        layout[id] = { ...layout[id], rank };
        changed = true;
      }
      delete seed[key];
    } else if (key === "unassigned" || key.startsWith("section:")) sectionRanks[key] = rank;
  }
  if (send) {
    if (changed) saveJoinedRoomLayout(layout);
    if (Object.keys(seed).length) {
      void send("/api/sidebar/seed", { method: "POST", body: JSON.stringify(seed) })
        .then(() => remember(marker, "1")).catch(() => {});
    } else remember(marker, "1");
  }
  return {
    ...rows, sectionRanks,
    bots: rows.bots.map((row) => row.rank ? row : { ...row, rank: seed["bot:" + row.id] }),
    groups: rows.groups.map((row) => row.rank ? row : { ...row, rank: seed["group:" + row.id] }),
  };
}

const prefix = (host: string) => "sidebar.unsent." + host + "/";

/** Record the drop before the bot queue debounces it. The tab's lock keeps
 * another window from claiming it while this one can still send it. */
export function createRankSaves(initialHost?: string) {
  const owner = "sidebar-" + (crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join("-"));
  let received: Rows | undefined;
  const pending = new Map<string, Saved>();
  const failed = new Set<string>();
  const original = new Map<string, string>();
  const lanes = new Map<string, Promise<unknown>>();
  let host = initialHost ?? "";
  let cacheDirty = false;
  const storageKey = (key: string) => prefix(host) + key;
  const retire = (key: string, superseded = false) => {
    pending.delete(key);
    original.delete(key);
    failed.delete(key);
    remember(storageKey(key), undefined, superseded ? undefined : owner);
  };
  return {
    hydrate(snapshot: Partial<Rows> & Pick<Rows, "bots"> & { sidebarRank?: number }, send: Send) {
      const sidebarHostId = snapshot.sidebarRank === 1 ? snapshot.sidebarHostId : undefined;
      // Recovery compares against the host before local seeds and pending moves.
      received = {
        bots: snapshot.bots,
        groups: snapshot.groups ?? [],
        createdSections: snapshot.createdSections ?? [],
        sidebarHostId,
        sectionRanks: sidebarHostId ? snapshot.sectionRanks ?? {} : undefined,
      };
      const seeded = sidebarHostId ? initialRanks(received, send) : received;
      const rows = {
        ...seeded,
        bots: seeded.bots.map((bot) => ({ ...bot, ...this.overlay("bot:" + bot.id, bot) })),
        groups: seeded.groups.map((group) => ({ ...group, ...this.overlay("group:" + group.id, group) })),
        sectionRanks: seeded.sectionRanks && this.sections(seeded.sectionRanks),
      };
      return { ...rows, sidebarOrder: sidebarOrderFor(rows, loadSidebarOrder()) };
    },
    mount() {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => { resolve = done; });
      void navigator.locks?.request(owner, () => promise).catch(() => {});
      return resolve;
    },
    takeCacheChange() {
      const changed = cacheDirty;
      cacheDirty = false;
      return changed;
    },
    start(key: string, patch: Partial<Move>, before?: Partial<Move>) {
      if (!patch.rank) {
        // A picker edit supersedes both the old destination and its gap.
        if (patch.section !== undefined) retire(key, true);
        return;
      }
      cacheDirty = true;
      const previous = pending.get(key);
      const section = patch.section ?? previous?.move.section;
      if (section === undefined && patch.rank === original.get(key)) {
        retire(key);
        return;
      }
      if (before?.rank && !original.has(key) && !failed.has(key)) original.set(key, before.rank);
      const move = { rank: patch.rank, ...(section !== undefined && { section }) };
      const fromSection = previous?.fromSection ?? (before && (before.section ?? ""));
      // null marks a row that was unranked, unlike a record from before fromRank.
      const fromRank = previous ? previous.fromRank : before && (before.rank ?? null);
      // Two debounced drags can reuse the original rank in a new section.
      // Until sent, that rank on the host proves nothing about the drop.
      const saved = { owner, move, fromSection, fromRank, ...(patch.rank === original.get(key) && { queuedSameRank: true }) };
      pending.set(key, saved);
      failed.delete(key);
      remember(storageKey(key), JSON.stringify(saved));
    },
    original: (key: string) => original.get(key),
    overlay(key: string, row?: Partial<Move>, live = false) {
      const saved = pending.get(key);
      if (!saved || (live && !failed.has(key))) return;
      if (row && failed.has(key) && obsolete(saved, row)) {
        retire(key);
        return;
      }
      return saved.move;
    },
    sections(ranks: Record<string, string>, live = false) {
      const result = { ...ranks };
      for (const key of pending.keys()) {
        const move = (key === "unassigned" || key.startsWith("section:")) && this.overlay(key, { rank: ranks[key] }, live);
        if (move) result[key] = move.rank;
      }
      return result;
    },
    async send<T>(key: string, rank: string | undefined, request: () => Promise<T>): Promise<T> {
      if (!rank) return request();
      original.delete(key);
      const sending = pending.get(key);
      if (sending?.queuedSameRank) {
        delete sending.queuedSameRank;
        remember(storageKey(key), JSON.stringify(sending), owner);
      }
      const previous = lanes.get(key);
      const call = previous ? previous.then(request, request) : request();
      lanes.set(key, call);
      try {
        const body = await call;
        if (sending && pending.get(key) === sending) retire(key);
        return body;
      } catch (error) {
        if (sending && pending.get(key) === sending) failed.add(key);
        throw error;
      } finally {
        if (lanes.get(key) === call) lanes.delete(key);
      }
    },
    async recover(id: string, dispatch: (action: Action) => void) {
      const rows = received;
      if (!rows || rows.sidebarHostId !== id) return;
      if (host && host !== id) {
        pending.clear();
        original.clear();
        failed.clear();
      }
      host = id;
      const claim = (key: string, raw: string, saved: Saved) => {
        if (localStorage.getItem(storageKey(key)) !== raw || (pending.has(key) && !failed.has(key))) return;
        const row = key.startsWith("bot:") ? rows.bots.find((bot) => bot.id === key.slice(4))
          : key.startsWith("group:") ? rows.groups.find((room) => room.id === key.slice(6))
          : { rank: rows.sectionRanks?.[key], section: undefined };
        if (!row) return;
        if (obsolete(saved, row)) {
          retire(key, true);
          return;
        }
        const { move } = saved;
        if (move.section === (row.section ?? "")) delete move.section;
        if (key.startsWith("bot:")) dispatch({ type: "updateBot", botId: key.slice(4), patch: move });
        else if (key.startsWith("group:")) dispatch({ type: "patchGroup", groupId: key.slice(6), patch: move });
        else dispatch({ type: "sectionRank", id: key, rank: move.rank });
      };
      try {
        for (const name of Object.keys(localStorage)) {
          if (!name.startsWith(prefix(id)) && !name.startsWith(prefix(""))) continue;
          const raw = localStorage.getItem(name)!;
          const parsed = unsent.safeParse(JSON.parse(raw));
          if (!parsed.success) continue;
          const { owner: previous } = parsed.data;
          const key = name.slice(name.indexOf("/") + 1);
          if (!key.startsWith("bot:") && !key.startsWith("group:") && !key.startsWith("section:") && key !== "unassigned") continue;
          if (name !== storageKey(key)) {
            if (localStorage.getItem(storageKey(key))) continue;
            remember(storageKey(key), raw);
            remember(name);
          }
          if (previous === owner || !navigator.locks) claim(key, raw, parsed.data);
          else await navigator.locks.request(previous, { ifAvailable: true }, (lock) => {
            if (lock) claim(key, raw, parsed.data);
          });
        }
      } catch { /* Private or blocked storage. */ }
    },
  };
}
