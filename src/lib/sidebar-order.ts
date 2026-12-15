import { rankBetween, rankSchema, seedRank } from "../../shared/sidebar-rank";
import type { Message } from "@/state/store";
import { chatNeedsYou, isSentByPerson } from "./open-question";
import { userSectionId } from "./sidebar-layout";
import { isUnassignedSection } from "../../shared/section-names";

export type SidebarItemKind = "bot" | "group";
export type SidebarItemOrder = Record<string, string[]>;

export type JoinedRoomLayout = Record<string, { section?: string; pinned?: boolean; rank?: string }>;
const ROOM_LAYOUT_KEY = "openmausbot.sidebarRooms.v1";
const ROOM_PIN_PREFIX = "openmausbot.sidebarRoomPin.v1:";
export const ROOM_LAYOUT_EVENT = "orbit-sidebar-rooms";

export function isRoomLayoutKey(key: string | null): boolean {
  return key === null || key === ROOM_LAYOUT_KEY || key.startsWith(ROOM_PIN_PREFIX);
}

// A section edit in another tab must never write a snapshot of the pins.
const pinKey = (roomId: string, seat: string) => ROOM_PIN_PREFIX + roomId + ":" + seat;
const unsaved = new Map<string, { before: string | null; pinned: boolean }>();
const legacySeats = new Map<string, string>();

function legacySeat(key: string): string | undefined {
  try {
    return localStorage.getItem(key) ?? legacySeats.get(key) ?? sessionStorage.getItem(key) ?? undefined;
  } catch {
    return legacySeats.get(key);
  }
}

// Old room-only choices belong to the seat already using them on this browser.
export function bindLegacyPin(roomId: string, seat: string): void {
  const key = ROOM_PIN_PREFIX + roomId;
  if (legacySeat(key) !== undefined) return;
  try {
    localStorage.setItem(key, seat);
  } catch {
    legacySeats.set(key, seat);
    try { sessionStorage.setItem(key, seat); } catch {}
  }
}

export function loadJoinedRoomPin(roomId: string, seat: string, legacy?: boolean): boolean | undefined {
  const key = pinKey(roomId, seat);
  let saved: string | null = null;
  try { saved = localStorage.getItem(key); } catch {}
  try {
    const pending = unsaved.get(key) ?? JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (pending?.before === saved && typeof pending.pinned === "boolean") return pending.pinned;
  } catch {}
  try {
    const choice = saved && JSON.parse(saved);
    if (typeof choice?.pinned === "boolean") return choice.pinned;
    if (legacy !== undefined && (legacySeat(ROOM_PIN_PREFIX + roomId) ?? seat) === seat) return legacy;
  } catch {}
  return undefined;
}

export function saveJoinedRoomPin(roomId: string, seat: string, pinned: boolean): void {
  const key = pinKey(roomId, seat);
  unsaved.delete(key);
  let before: string | null = null;
  try {
    before = localStorage.getItem(key);
    // A later unpin can have the same value as the one before a failed pin.
    localStorage.setItem(key, JSON.stringify({ pinned, revision: crypto.randomUUID() }));
    try { sessionStorage.removeItem(key); } catch {}
  } catch {
    // Keep a failed write across reloads of this tab until the stored choice changes.
    try { sessionStorage.setItem(key, JSON.stringify({ before, pinned })); }
    catch { unsaved.set(key, { before, pinned }); }
  }
  window.dispatchEvent(new Event(ROOM_LAYOUT_EVENT));
}

// A failed write stays in this window until the stored layout changes.
let unsavedLayout: { before: string | null; layout: JoinedRoomLayout } | null = null;

export function loadJoinedRoomLayout(): JoinedRoomLayout {
  let saved: string | null = null;
  try { saved = localStorage.getItem(ROOM_LAYOUT_KEY); } catch {}
  if (unsavedLayout?.before === saved) return { ...unsavedLayout.layout };
  try {
    const value: unknown = JSON.parse(saved ?? "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).flatMap(([id, entry]) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const { section, pinned } = entry as { section?: unknown; pinned?: unknown };
      const rank = rankSchema.safeParse("rank" in entry ? entry.rank : undefined).data;
      return [[id, { ...(rank && { rank }), ...(typeof section === "string" ? { section } : {}), ...(typeof pinned === "boolean" ? { pinned } : {}) }]];
    }));
  } catch {
    return {};
  }
}

export function saveJoinedRoomLayout(layout: JoinedRoomLayout): void {
  let before: string | null = null;
  try {
    before = localStorage.getItem(ROOM_LAYOUT_KEY);
    localStorage.setItem(ROOM_LAYOUT_KEY, JSON.stringify(layout));
    unsavedLayout = null;
  } catch {
    unsavedLayout = { before, layout };
  }
  window.dispatchEvent(new CustomEvent(ROOM_LAYOUT_EVENT, { detail: layout }));
}

export type SidebarOrder = {
  sectionOrder: string[];
  itemOrder: SidebarItemOrder;
};

export type SidebarPriority = "chief" | "pinned";

export type SidebarPriorityPartition = {
  chief: string[];
  pinned: string[];
  regular: SidebarItemOrder;
};

export const UNASSIGNED_SECTION_ID = "unassigned";

export function sectionIdFor(section?: string): string {
  const name = section?.trim() ?? "";
  return isUnassignedSection(name) ? UNASSIGNED_SECTION_ID : userSectionId(name);
}

export function sidebarPriorityFor(value: { chiefOfStaff?: boolean; pinned?: boolean }): SidebarPriority | null {
  if (value.chiefOfStaff) return "chief";
  if (value.pinned) return "pinned";
  return null;
}

/** Bot-to-bot channels stay out of every list until the person posts there or a card waits on them; their comm chips open them. */
export function listedGroups<T extends { dm?: boolean; messages?: readonly Message[]; pageHead?: string; hasMore?: boolean }>(groups: readonly T[]): T[] {
  return groups.filter((group) => !group.dm || isJoined(group.messages ?? [], group.pageHead, group.hasMore));
}

function isJoined(messages: readonly Message[], pageHead?: string, hasMore?: boolean): boolean {
  return messages.some(isSentByPerson) || chatNeedsYou({ messages, pageHead, hasMore });
}

/** Search hits minus those inside a bot-to-bot channel that listedGroups hides. */
export function listedSearchHits<H extends { groupId?: string }>(
  hits: readonly H[],
  groups: readonly { id: string; dm?: boolean; messages?: readonly Message[] }[],
): H[] {
  const hidden = new Set(groups.filter((group) => !listedGroups([group]).length).map((group) => group.id));
  return hits.filter((hit) => !hit.groupId || !hidden.has(hit.groupId));
}

export function sidebarItemKey(kind: SidebarItemKind, id: string): string {
  return `${kind}:${id}`;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

export function orderedSidebarItems(present: readonly string[], saved: readonly string[] = []): string[] {
  const visible = unique(present);
  const visibleSet = new Set(visible);
  const result = unique(saved).filter((key) => visibleSet.has(key));
  const placed = new Set(result);
  for (const key of visible) {
    if (!placed.has(key)) result.push(key);
  }
  return result;
}

export function partitionSidebarItemKeys(
  sectionOrder: readonly string[],
  itemOrder: Readonly<SidebarItemOrder>,
  priorityByKey: Readonly<Record<string, SidebarPriority | null | undefined>>,
): SidebarPriorityPartition {
  const partition: SidebarPriorityPartition = { chief: [], pinned: [], regular: {} };
  const seen = new Set<string>();
  const sections = [...new Set([...sectionOrder, ...Object.keys(itemOrder)])];
  for (const sectionId of sections) {
    const regular = (partition.regular[sectionId] ??= []);
    for (const key of itemOrder[sectionId] ?? []) {
      if (seen.has(key)) continue;
      seen.add(key);
      const priority = priorityByKey[key];
      if (priority) partition[priority].push(key);
      else regular.push(key);
    }
  }
  return partition;
}

export function normalizeSidebarOrder(
  order: SidebarOrder,
  presentSections: readonly string[],
  presentItems: Readonly<Record<string, readonly string[]>>,
): SidebarOrder {
  const sections = unique(presentSections);
  const sectionSet = new Set(sections);
  const savedSections = unique(order.sectionOrder).filter((id) => sectionSet.has(id));
  for (const id of sections) {
    if (savedSections.includes(id)) continue;
    const naturalIndex = sections.indexOf(id);
    const predecessor = sections.slice(0, naturalIndex).reverse().find((candidate) => savedSections.includes(candidate));
    const successor = sections.slice(naturalIndex + 1).find((candidate) => savedSections.includes(candidate));
    if (predecessor) savedSections.splice(savedSections.indexOf(predecessor) + 1, 0, id);
    else if (successor) savedSections.splice(savedSections.indexOf(successor), 0, id);
    else savedSections.push(id);
  }
  const itemOrder: SidebarItemOrder = {};
  for (const id of sections) {
    itemOrder[id] = orderedSidebarItems(presentItems[id] ?? [], order.itemOrder[id] ?? []);
  }
  return { sectionOrder: savedSections, itemOrder };
}

export type SidebarItemDropPlace = "before" | "after" | "end";

export function moveSidebarItem(
  itemOrder: SidebarItemOrder,
  _fromSectionId: string,
  targetSectionId: string,
  fromKey: string,
  targetKey?: string,
  place: SidebarItemDropPlace = "before",
): SidebarItemOrder {
  const next: SidebarItemOrder = Object.fromEntries(
    Object.entries(itemOrder).map(([id, keys]) => [id, unique(keys)]),
  );
  for (const keys of Object.values(next)) {
    let index = keys.indexOf(fromKey);
    while (index >= 0) {
      keys.splice(index, 1);
      index = keys.indexOf(fromKey);
    }
  }
  const target = next[targetSectionId] ?? (next[targetSectionId] = []);
  if (place === "end" || !targetKey) {
    target.push(fromKey);
    return next;
  }
  const targetIndex = target.indexOf(targetKey);
  target.splice(targetIndex < 0 ? target.length : targetIndex + (place === "after" ? 1 : 0), 0, fromKey);
  return next;
}

export function moveSidebarItemWithinTier(
  itemOrder: SidebarItemOrder,
  sectionId: string,
  fromKey: string,
  targetKey: string,
  tierKeys: readonly string[],
  place: Exclude<SidebarItemDropPlace, "end"> = "before",
): SidebarItemOrder {
  const next: SidebarItemOrder = Object.fromEntries(
    Object.entries(itemOrder).map(([id, keys]) => [id, unique(keys)]),
  );
  const keys = next[sectionId] ?? [];
  const slots = keys.flatMap((key, index) => (tierKeys.includes(key) ? [index] : []));
  const tier = slots.map((index) => keys[index]!);
  const fromIndex = tier.indexOf(fromKey);
  const targetIndex = tier.indexOf(targetKey);
  if (fromIndex < 0 || targetIndex < 0 || fromIndex === targetIndex) return next;
  tier.splice(fromIndex, 1);
  tier.splice(tier.indexOf(targetKey) + (place === "after" ? 1 : 0), 0, fromKey);
  for (const [index, slot] of slots.entries()) keys[slot] = tier[index]!;
  return next;
}

type RankedRow = { id: string; section?: string; rank?: string; rankId?: string };
type SidebarRows = { bots: readonly RankedRow[]; groups: readonly RankedRow[]; sectionRanks?: Record<string, string>; createdSections?: string[] };

function sidebarRanks(rows: SidebarRows) {
  const ranks = { ...rows.sectionRanks };
  for (const bot of rows.bots) if (bot.rank) ranks["bot:" + bot.id] = bot.rank;
  for (const group of rows.groups) if (group.rank) ranks["group:" + group.id] = group.rank;
  return ranks;
}

/** Keep the same natural order for unranked rows. Concurrent drops into
 * one gap can tie, so break ties by portable id (bot ids differ by PC). */
export function sidebarOrderFor(rows: SidebarRows, fallback: SidebarOrder): SidebarOrder {
  if (!rows.sectionRanks) return fallback;
  const ranks = sidebarRanks(rows);
  const ids = new Map<string, string>();
  const itemOrder: SidebarItemOrder = {};
  const add = (key: string, row: RankedRow) => {
    (itemOrder[sectionIdFor(row.section)] ??= []).push(key);
    if (row.rankId) ids.set(key, "bot:" + row.rankId);
  };
  for (const row of rows.groups) add("group:" + row.id, row);
  for (const row of rows.bots) add("bot:" + row.id, row);
  const compare = (a: string, b: string) => {
    const x = ranks[a], y = ranks[b];
    if (!x || !y) return Number(!x) - Number(!y);
    if (x !== y) return x < y ? -1 : 1;
    const left = ids.get(a) ?? a, right = ids.get(b) ?? b;
    return left < right ? -1 : Number(left > right);
  };
  for (const keys of Object.values(itemOrder)) keys.sort(compare);
  const sectionOrder = unique([UNASSIGNED_SECTION_ID, ...(rows.createdSections ?? []).map(sectionIdFor), ...Object.keys(itemOrder)]).sort(compare);
  return { sectionOrder, itemOrder };
}

export function sidebarSeed(rows: SidebarRows, saved: SidebarOrder) {
  const ranks = sidebarRanks(rows);
  const natural = sidebarOrderFor({ ...rows, sectionRanks: rows.sectionRanks ?? {} }, saved);
  // Keep slots for joined rooms even if their separate request hasn't returned.
  for (const [section, keys] of Object.entries(saved.itemOrder)) {
    for (const key of keys) if (key.startsWith("group:joined:")) (natural.itemOrder[section] ??= []).push(key);
  }
  const order = normalizeSidebarOrder(saved, natural.sectionOrder, natural.itemOrder);
  const seed: Record<string, string> = {};
  for (const list of [order.sectionOrder, ...Object.values(order.itemOrder)]) {
    // When another client already seeded the shared rows, keep local
    // entries (including a late joined room) between their saved neighbours.
    const anchors = list.filter((key) => ranks[key]);
    let anchor = 0;
    let left: string | undefined;
    for (const [i, key] of list.entries()) {
      if (ranks[key]) {
        left = ranks[key];
        anchor++;
        continue;
      }
      let rank = seedRank(i);
      const next = anchors[anchor];
      const right = next && ranks[next];
      if ((left && left >= rank) || (right && right <= rank)) {
        const gap = rankBetween(left, right);
        if (gap && gap.length <= 30) rank = gap + "0S";
      }
      seed[key] = left = rank;
    }
  }
  return seed;
}

/** The normal drop touches one row. New, unranked predecessors need
 * positions too. Equal or exhausted neighbours only rebalance this tier. */
export function dropRanks(keys: string[], moved: string, ranks: Record<string, string>, original?: string) {
  const edits: Record<string, string> = {};
  let left: string | undefined;
  const index = keys.indexOf(moved);
  for (let i = 0; i <= index; i++) {
    const key = keys[i]!;
    if (i < index && ranks[key]) {
      left = ranks[key];
      continue;
    }
    const right = ranks[keys[index + 1]!];
    const keep = [key === moved ? original : undefined, ranks[key]].find((rank) => rank && (!left || rank > left) && (!right || rank < right));
    const rank: string | undefined = keep ?? rankBetween(left, right);
    if (!rank) return Object.fromEntries(keys.map((id, n) => [id, seedRank(n) + "V"]));
    if (rank !== ranks[key]) edits[key] = rank;
    left = rank;
  }
  return edits;
}

export function sidebarDropPatches(
  rows: SidebarRows, tier: string[], from: string, section: string | undefined, original?: string,
) {
  const current = sidebarRanks(rows);
  const ranks = rows.sectionRanks ? dropRanks(tier, from, current, original) : {};
  const patches = new Map<string, { rank?: string; section?: string }>();
  for (const [key, rank] of Object.entries(ranks)) patches.set(key, { rank });
  // A section-only patch would drop a rank still queued from an earlier drag.
  if (section !== undefined) patches.set(from, { ...(rows.sectionRanks && { rank: current[from] }), ...patches.get(from), section });
  return patches;
}

export type SidebarStartupBot = {
  id: string;
  section?: string;
  hidden?: boolean;
  chiefOfStaff?: boolean;
  pinned?: boolean;
};

export type SidebarStartupGroup = {
  id: string;
  dm?: boolean;
  section?: string;
  pinned?: boolean;
};

/** Every listed chat in the order the sidebar renders it, before search or folded sections:
 * chief tier, then pinned tier, then each section's regular items. Mirrors Sidebar.tsx. */
export function sidebarOrderedItems(
  bots: readonly SidebarStartupBot[],
  groups: readonly SidebarStartupGroup[],
  order: SidebarOrder,
): { kind: SidebarItemKind; id: string }[] {
  const items = [
    ...listedGroups(groups).map((group) => ({
      key: sidebarItemKey("group", group.id),
      kind: "group" as const,
      id: group.id,
      sectionId: sectionIdFor(group.section),
      priority: sidebarPriorityFor(group),
    })),
    ...bots
      .filter((bot) => !bot.hidden)
      .map((bot) => ({
        key: sidebarItemKey("bot", bot.id),
        kind: "bot" as const,
        id: bot.id,
        sectionId: sectionIdFor(bot.section),
        priority: sidebarPriorityFor(bot),
      })),
  ];
  const itemByKey = new Map(items.map((item) => [item.key, item]));
  const itemsBySection: SidebarItemOrder = {};
  for (const item of items) (itemsBySection[item.sectionId] ??= []).push(item.key);
  const sections = [UNASSIGNED_SECTION_ID, ...Object.keys(itemsBySection).filter((id) => id !== UNASSIGNED_SECTION_ID)];
  const normalized = normalizeSidebarOrder(order, sections, itemsBySection);
  const priorityByKey = Object.fromEntries(items.map((item) => [item.key, item.priority]));
  const partition = partitionSidebarItemKeys(normalized.sectionOrder, normalized.itemOrder, priorityByKey);
  return [
    ...partition.chief,
    ...partition.pinned,
    ...normalized.sectionOrder.flatMap((id) => partition.regular[id] ?? []),
  ].flatMap((key) => {
    const item = itemByKey.get(key);
    return item ? [{ kind: item.kind, id: item.id }] : [];
  });
}

/** The id the sidebar renders first. */
export function preferredStartupSelectionId(
  bots: readonly SidebarStartupBot[],
  groups: readonly SidebarStartupGroup[],
  order: SidebarOrder,
): string {
  return sidebarOrderedItems(bots, groups, order)[0]?.id ?? bots[0]?.id ?? "";
}

export function sameSidebarOrder(a: SidebarOrder, b: SidebarOrder): boolean {
  if (a.sectionOrder.length !== b.sectionOrder.length) return false;
  if (a.sectionOrder.some((id, index) => id !== b.sectionOrder[index])) return false;
  const ids = new Set([...Object.keys(a.itemOrder), ...Object.keys(b.itemOrder)]);
  for (const id of ids) {
    const left = a.itemOrder[id] ?? [];
    const right = b.itemOrder[id] ?? [];
    if (left.length !== right.length || left.some((key, index) => key !== right[index])) return false;
  }
  return true;
}
