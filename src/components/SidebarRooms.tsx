import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { roomAuthorIsMine } from "../../shared/room-routing";
import { visitorName } from "../../shared/visitors";

import { linkWords } from "@/lib/composer-attachments";
import { useI18n } from "@/lib/i18n";
import { useJoinedRooms, useLoadedJoinedRooms } from "@/lib/joined-rooms";
import {
  bindLegacyPin, isRoomLayoutKey, listedGroups, loadJoinedRoomLayout, loadJoinedRoomPin, ROOM_LAYOUT_EVENT,
  saveJoinedRoomLayout, saveJoinedRoomPin, sidebarPriorityFor, type JoinedRoomLayout, type SidebarItemKind, type SidebarOrder,
} from "@/lib/sidebar-order";
import { loadSidebarOrder, saveSidebarOrder } from "@/lib/sidebar-preferences";
import { joinedPhase, joinedRoomBase, joinedRoomIdOf, joinedSelection, roomPictureUrl } from "@/lib/team-rooms";
import { sameRows, useStore, useStoreSelect, type Action, type Bot, type Group } from "@/state/store";

import { BotListItem, GroupListItem } from "./SidebarConversations";

type MovedPin = { kind: SidebarItemKind; id: string };

const LISTED_BOT = ["id", "name", "title", "section", "hidden", "pinned", "chiefOfStaff"] as const;
const LISTED_GROUP = ["id", "name", "section", "pinned"] as const;
/** What the list itself may read of a chat; a row reads the rest of its own chat, so a new line redraws one row. */
export type ListedBot = Pick<Bot, (typeof LISTED_BOT)[number]>;
export type ListedGroup = Pick<Group, (typeof LISTED_GROUP)[number]>;

const sameBots = sameRows(LISTED_BOT);
const sameGroups = sameRows(LISTED_GROUP);

export function useSidebarOrder() {
  const [order, setOrder] = useState(() => loadSidebarOrder());
  const current = useRef(order);
  const pending = useRef<{ pin: MovedPin; before: SidebarOrder; optimistic?: Bot | Group } | null>(null);
  const save = (next: SidebarOrder, pin?: MovedPin) => {
    pending.current = pin && !joinedRoomIdOf(pin.id) ? { pin, before: current.current } : null;
    current.current = next;
    setOrder(next);
    saveSidebarOrder(next);
  };
  const error = useStoreSelect((state) => state.error);
  const moved = useStoreSelect((state) => {
    const pin = pending.current?.pin;
    return pin && (pin.kind === "bot" ? state.bots : state.groups).find((item) => item.id === pin.id);
  });
  // The store rolls back a rejected patch, but the row's slot lives here.
  useLayoutEffect(() => {
    const move = pending.current;
    if (!move) return;
    if (moved && !moved.pinned) {
      move.optimistic ??= moved;
      if (moved === move.optimistic) return;
    }
    pending.current = null;
    if (moved?.pinned && error) save(move.before);
  }, [moved, error]);
  return { sidebarOrder: order, sidebarOrderRef: current, saveOrder: save };
}

export function useSidebarRooms() {
  const { t } = useI18n();
  const { state, dispatch, flushBotPatches } = useStore(["config", "cachedProfile", "createdSections", "hydrated", "snapshots", "revealed"]);
  const bots: readonly ListedBot[] = useStoreSelect((store) => store.bots, sameBots);
  const listed: readonly ListedGroup[] = useStoreSelect((store) => listedGroups(store.groups), sameGroups);
  const rooms = useJoinedRooms();
  const [layout, setLayout] = useState(loadJoinedRoomLayout);
  useEffect(() => {
    for (const room of rooms) {
      if (layout[room.roomId]?.pinned !== undefined) bindLegacyPin(room.roomId, room.me.id);
    }
  }, [layout, rooms]);
  useEffect(() => {
    const changed = (event: Event) => setLayout((event as CustomEvent<JoinedRoomLayout>).detail ?? loadJoinedRoomLayout());
    const stored = (event: StorageEvent) => {
      if (isRoomLayoutKey(event.key)) setLayout(loadJoinedRoomLayout());
    };
    window.addEventListener(ROOM_LAYOUT_EVENT, changed);
    window.addEventListener("storage", stored);
    return () => {
      window.removeEventListener(ROOM_LAYOUT_EVENT, changed);
      window.removeEventListener("storage", stored);
    };
  }, []);
  // Sidebar models only; joined rooms never enter the application store.
  const groups = useMemo<Group[]>(() => rooms.map((room) => {
    const phase = joinedPhase(room);
    const last = room.lastEntry;
    const me = room.state?.me;
    const inherited = room.me.host && me?.host && me.id === room.me.id ? me.pinned : undefined;
    const preview = phase === "removed" ? t("teamRoom.removed") : phase === "left" ? t("teamRoom.left") : last ? t(roomAuthorIsMine(last.author, room.me) ? "chrome.youPrefix" : "chrome.speakerPrefix", {
      name: last.author.kind === "host" ? room.state?.host ?? last.author.name : visitorName(last.author), text: linkWords(last.text) || last.files?.map((file) => file.name).join(", ") || "",
    }) : (room.state?.host ?? "");
    return {
      id: joinedSelection(room.roomId), threadId: joinedSelection(room.roomId),
      name: room.state?.roomName ?? "", memberIds: [], messages: [], bulletin: preview, createdAt: 0, unread: false,
      defaultResponder: { kind: "everyone" }, ...layout[room.roomId],
      pinned: loadJoinedRoomPin(room.roomId, room.me.id, layout[room.roomId]?.pinned) ?? inherited,
    };
  }), [rooms, layout, t]);
  const merged = useMemo(() => ({ bots, groups: [...listed, ...groups] }), [bots, listed, groups]);
  const patch = useCallback((action: Action) => {
    const id = action.type === "patchGroup" ? joinedRoomIdOf(action.groupId) : null;
    if (id && action.type === "patchGroup") {
      const room = rooms.find((each) => each.roomId === id);
      if (!room) return false;
      const { pinned, ...patch } = action.patch;
      if (Object.keys(patch).length) {
        const next = loadJoinedRoomLayout();
        next[id] = { ...next[id], ...patch };
        if (pinned === false && patch.section !== undefined) {
          return saveJoinedRoomLayout(next, { roomId: id, seat: room.me.id });
        }
        saveJoinedRoomLayout(next);
      }
      if (typeof pinned === "boolean") saveJoinedRoomPin(id, room.me.id, pinned);
    } else dispatch(action);
    return true;
  }, [rooms, dispatch]);
  const moveToSection = (kind: SidebarItemKind, id: string, section: string) => {
    const item = (kind === "bot" ? merged.bots : merged.groups).find((row) => row.id === id);
    if (!item) return false;
    const changes = sidebarPriorityFor(item) === "pinned" ? { section, pinned: false } : { section };
    return kind === "bot"
      ? patch({ type: "updateBot", botId: id, patch: changes })
      : patch({ type: "patchGroup", groupId: id, patch: changes });
  };
  return { state: { ...state, ...merged }, rooms: groups, dispatch: patch, moveToSection, flushBotPatches };
}

function useReselect(onReselect?: () => void) {
  const latest = useRef(onReselect);
  useLayoutEffect(() => { latest.current = onReselect; }, [onReselect]);
  return useCallback(() => latest.current?.(), []);
}

export const SidebarBotListItem = memo(function SidebarBotListItem({ id, ...props }: { id: string } & Omit<ComponentProps<typeof BotListItem>, "bot">) {
  const reselect = useReselect(props.onReselect);
  const bot = useStoreSelect((state) => state.bots.find((each) => each.id === id));
  return bot ? <BotListItem {...props} onReselect={reselect} bot={bot} /> : null;
});

export const SidebarGroupListItem = memo(function SidebarGroupListItem({ id, joinedGroup, ...props }: { id: string; joinedGroup?: Group } & Omit<ComponentProps<typeof GroupListItem>, "group">) {
  const reselect = useReselect(props.onReselect);
  const roomId = joinedRoomIdOf(id);
  const room = useLoadedJoinedRooms().find((each) => each.roomId === roomId);
  const group = useStoreSelect((state) => state.groups.find((each) => each.id === id));
  if (roomId === null) return group ? <GroupListItem {...props} onReselect={reselect} group={group} /> : null;
  return joinedGroup ? <GroupListItem {...props} onReselect={reselect} group={joinedGroup} joined picture={roomPictureUrl(joinedRoomBase(roomId), room?.state?.picture)} preview={joinedGroup.bulletin} unread={room?.unread ?? 0} at={room?.lastEntry?.at} /> : null;
});
