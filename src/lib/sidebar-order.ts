import type { Message } from "@/state/store";
import { chatNeedsYou, isSentByPerson } from "./open-question";
import { userSectionId } from "./sidebar-layout";
import { joinedRoomIdOf } from "./team-rooms";
import { isUnassignedSection } from "../../shared/section-names";

export type SidebarItemKind = "bot" | "group";
export type SidebarItemOrder = Record<string, string[]>;

export type JoinedRoomLayout = Record<string, { section?: string; pinned?: boolean }>;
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

function writePin(key: string, pinned: boolean) {
  // A later unpin can have the same value as the one before a failed pin.
  localStorage.setItem(key, JSON.stringify({ pinned, revision: crypto.randomUUID() }));
  unsaved.delete(key);
  try { sessionStorage.removeItem(key); } catch {}
}

export function saveJoinedRoomPin(roomId: string, seat: string, pinned: boolean): void {
  const key = pinKey(roomId, seat);
  let before: string | null = null;
  try {
    before = localStorage.getItem(key);
    writePin(key, pinned);
  } catch {
    // Keep a failed write across reloads of this tab until the stored choice changes.
    unsaved.delete(key);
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
      return [[id, { ...(typeof section === "string" ? { section } : {}), ...(typeof pinned === "boolean" ? { pinned } : {}) }]];
    }));
  } catch {
    return {};
  }
}

export function saveJoinedRoomLayout(layout: JoinedRoomLayout, unpin?: { roomId: string; seat: string }): boolean {
  let before: string | null = null;
  try {
    before = localStorage.getItem(ROOM_LAYOUT_KEY);
    const next = JSON.stringify(layout);
    localStorage.setItem(ROOM_LAYOUT_KEY, next);
    if (unpin) {
      try {
        writePin(pinKey(unpin.roomId, unpin.seat), false);
      } catch {
        // Undo only this move if the separate seat choice couldn't be saved.
        if (localStorage.getItem(ROOM_LAYOUT_KEY) === next) {
          if (before === null) localStorage.removeItem(ROOM_LAYOUT_KEY);
          else localStorage.setItem(ROOM_LAYOUT_KEY, before);
        }
        return false;
      }
    }
    unsavedLayout = null;
  } catch {
    if (unpin) return false;
    unsavedLayout = { before, layout };
  }
  window.dispatchEvent(new CustomEvent(ROOM_LAYOUT_EVENT, { detail: layout }));
  return true;
}

export type SidebarOrder = {
  sectionOrder: string[];
  itemOrder: SidebarItemOrder;
  /** Missing until the person first moves a pin: the pins then follow the sections. */
  pinnedOrder?: string[];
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
  return groups.filter((group) => !group.dm || group.messages?.some(isSentByPerson) || chatNeedsYou({ ...group, messages: group.messages ?? [] }));
}

export function searchChannels(groups: readonly { id: string; dm?: boolean; messages?: readonly Message[] }[]) {
  const channels = groups.filter((group) => group.dm);
  return channels.length ? `&channels=${listedGroups(channels).map((group) => encodeURIComponent(group.id)).join(",")}` : "";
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
  for (const key of visible) {
    if (!result.includes(key)) result.push(key);
  }
  return result;
}

/** The saved order of what is present; a newcomer goes next to its neighbour in the natural order. */
function placeNewcomers(saved: readonly string[], natural: readonly string[]): string[] {
  const present = new Set(natural);
  const result = unique(saved).filter((id) => present.has(id));
  for (const [index, id] of natural.entries()) {
    if (result.includes(id)) continue;
    const predecessor = natural.slice(0, index).reverse().find((candidate) => result.includes(candidate));
    const successor = natural.slice(index + 1).find((candidate) => result.includes(candidate));
    if (predecessor) result.splice(result.indexOf(predecessor) + 1, 0, id);
    else if (successor) result.splice(result.indexOf(successor), 0, id);
    else result.push(id);
  }
  return result;
}

export function partitionSidebarItemKeys(
  sectionOrder: readonly string[],
  itemOrder: Readonly<SidebarItemOrder>,
  priorityByKey: Readonly<Record<string, SidebarPriority | null | undefined>>,
  pinnedOrder?: readonly string[],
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
  if (pinnedOrder) partition.pinned = placeNewcomers(pinnedOrder, partition.pinned);
  return partition;
}

export function normalizeSidebarOrder(
  order: SidebarOrder,
  presentSections: readonly string[],
  presentItems: Readonly<Record<string, readonly string[]>>,
): SidebarOrder {
  const sections = unique(presentSections);
  const itemOrder: SidebarItemOrder = {};
  for (const id of sections) {
    itemOrder[id] = orderedSidebarItems(presentItems[id] ?? [], order.itemOrder[id] ?? []);
  }
  const sectionOrder = placeNewcomers(order.sectionOrder, sections);
  if (!order.pinnedOrder) return { sectionOrder, itemOrder };
  const present = new Set(Object.values(itemOrder).flat());
  return { sectionOrder, itemOrder, pinnedOrder: unique(order.pinnedOrder).filter((key) => present.has(key)) };
}

export type SidebarItemDropPlace = "before" | "after" | "end";

export function canMoveToSection(priority: SidebarPriority | null, from: string, to: string) {
  return priority === "pinned" || (priority === null && from !== to);
}

export function sidebarRowDrop(
  itemOrder: SidebarItemOrder,
  from: { key: string; sectionId: string },
  to: { key: string; sectionId: string },
  priorityByKey: Readonly<Record<string, SidebarPriority | null>>,
  pinned: readonly string[],
) {
  const priority = priorityByKey[from.key];
  const target = priorityByKey[to.key];
  if (priority === "pinned" && target === "pinned") {
    const fromIndex = pinned.indexOf(from.key);
    const toIndex = pinned.indexOf(to.key);
    if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return null;
    const pinnedOrder = pinned.filter((key) => key !== from.key);
    pinnedOrder.splice(toIndex, 0, from.key);
    // Pins of one section keep sharing its slots in the order they show.
    const keys = itemOrder[from.sectionId] ?? [];
    const slots = pinnedOrder.filter((key) => keys.includes(key)).values();
    return {
      targetSectionId: undefined,
      itemOrder: { ...itemOrder, [from.sectionId]: keys.map((key) => pinnedOrder.includes(key) ? slots.next().value! : key) },
      pinnedOrder,
      edge: fromIndex < toIndex ? "bottom" as const : "top" as const,
    };
  }
  const leavingPins = priority === "pinned" && target === null;
  if (!leavingPins && (priority !== target || (priority && from.sectionId !== to.sectionId))) return null;
  const keys = itemOrder[to.sectionId] ?? [];
  const targetIndex = keys.indexOf(to.key);
  if (targetIndex < 0 || from.key === to.key) return null;
  const sourceIndex = keys.indexOf(from.key);
  const after = !leavingPins && from.sectionId === to.sectionId && sourceIndex >= 0 && sourceIndex < targetIndex;
  const place = after ? "after" : "before";
  return {
    targetSectionId: leavingPins || from.sectionId !== to.sectionId ? to.sectionId : undefined,
    itemOrder: target
      ? moveSidebarItemWithinTier(itemOrder, from.sectionId, from.key, to.key, keys.filter((key) => priorityByKey[key] === target), place)
      : moveSidebarItem(itemOrder, from.sectionId, to.sectionId, from.key, to.key, place),
    edge: after ? "bottom" as const : "top" as const,
  };
}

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

/** Groups joined on another PC stand after this PC's own chats, wherever nothing else places them. */
export function joinedLast<T extends { id: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => Number(joinedRoomIdOf(a.id) !== null) - Number(joinedRoomIdOf(b.id) !== null));
}

/** Every listed chat in the order the sidebar renders it, before search or folded sections:
 * chief tier, then pinned tier, then each section's regular items. Mirrors Sidebar.tsx. */
export function sidebarOrderedItems(
  bots: readonly SidebarStartupBot[],
  groups: readonly SidebarStartupGroup[],
  order: SidebarOrder,
): { kind: SidebarItemKind; id: string }[] {
  const items = joinedLast([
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
  ]);
  const itemByKey = new Map(items.map((item) => [item.key, item]));
  const itemsBySection: SidebarItemOrder = {};
  for (const item of items) (itemsBySection[item.sectionId] ??= []).push(item.key);
  const sections = [UNASSIGNED_SECTION_ID, ...Object.keys(itemsBySection).filter((id) => id !== UNASSIGNED_SECTION_ID)];
  const normalized = normalizeSidebarOrder(order, sections, itemsBySection);
  const priorityByKey = Object.fromEntries(items.map((item) => [item.key, item.priority]));
  const partition = partitionSidebarItemKeys(normalized.sectionOrder, normalized.itemOrder, priorityByKey, normalized.pinnedOrder);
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
  if (a.pinnedOrder?.length !== b.pinnedOrder?.length || a.pinnedOrder?.some((key, index) => key !== b.pinnedOrder?.[index])) return false;
  const ids = new Set([...Object.keys(a.itemOrder), ...Object.keys(b.itemOrder)]);
  for (const id of ids) {
    const left = a.itemOrder[id] ?? [];
    const right = b.itemOrder[id] ?? [];
    if (left.length !== right.length || left.some((key, index) => key !== right[index])) return false;
  }
  return true;
}
