import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { roomAuthorIsMine } from "../../shared/room-routing";

import { linkWords } from "@/lib/composer-attachments";
import { useI18n } from "@/lib/i18n";
import { useJoinedRooms, useLoadedJoinedRooms } from "@/lib/joined-rooms";
import {
  bindLegacyPin, isRoomLayoutKey, loadJoinedRoomLayout, loadJoinedRoomPin, ROOM_LAYOUT_EVENT,
  saveJoinedRoomLayout, saveJoinedRoomPin, sidebarPriorityFor, type JoinedRoomLayout, type SidebarItemKind, type SidebarOrder,
} from "@/lib/sidebar-order";
import { loadSidebarOrder, saveSidebarOrder } from "@/lib/sidebar-preferences";
import { joinedPhase, joinedRoomBase, joinedRoomIdOf, joinedSelection, roomPictureUrl } from "@/lib/team-rooms";
import { useStore, type Action, type AppState, type Bot, type Group } from "@/state/store";

import { GroupListItem } from "./SidebarConversations";

type MovedPin = { kind: SidebarItemKind; id: string };

export function useSidebarOrder(state: Pick<AppState, "bots" | "groups" | "error">) {
  const [order, setOrder] = useState(() => loadSidebarOrder());
  const current = useRef(order);
  const pending = useRef<{ pin: MovedPin; before: SidebarOrder; optimistic?: Bot | Group } | null>(null);
  const save = (next: SidebarOrder, pin?: MovedPin) => {
    pending.current = pin && !joinedRoomIdOf(pin.id) ? { pin, before: current.current } : null;
    current.current = next;
    setOrder(next);
    saveSidebarOrder(next);
  };
  // The store rolls back a rejected patch, but the row's slot lives here.
  useLayoutEffect(() => {
    const move = pending.current;
    if (!move) return;
    const row = (move.pin.kind === "bot" ? state.bots : state.groups).find((item) => item.id === move.pin.id);
    if (row && !row.pinned) {
      move.optimistic ??= row;
      if (row === move.optimistic) return;
    }
    pending.current = null;
    if (row?.pinned && state.error) save(move.before);
  }, [state.bots, state.groups, state.error]);
  return { sidebarOrder: order, sidebarOrderRef: current, saveOrder: save };
}

export function useSidebarRooms() {
  const { t } = useI18n();
  const { state, dispatch, flushBotPatches } = useStore();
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
      name: last.author.kind === "host" ? room.state?.host ?? last.author.name : last.author.name, text: linkWords(last.text) || last.files?.map((file) => file.name).join(", ") || "",
    }) : (room.state?.host ?? "");
    return {
      id: joinedSelection(room.roomId), threadId: joinedSelection(room.roomId),
      name: room.state?.roomName ?? "", memberIds: [], messages: [], bulletin: preview, createdAt: 0, unread: false,
      defaultResponder: { kind: "everyone" }, ...layout[room.roomId],
      pinned: loadJoinedRoomPin(room.roomId, room.me.id, layout[room.roomId]?.pinned) ?? inherited,
    };
  }), [rooms, layout, t]);
  const merged = useMemo(() => ({ ...state, groups: [...state.groups, ...groups] }), [state, groups]);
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
  return { state: merged, dispatch: patch, moveToSection, flushBotPatches };
}

export function SidebarGroupListItem(props: ComponentProps<typeof GroupListItem>) {
  const roomId = joinedRoomIdOf(props.group.id);
  const room = useLoadedJoinedRooms().find((each) => each.roomId === roomId);
  if (roomId === null) return <GroupListItem {...props} />;
  return <GroupListItem {...props} joined picture={roomPictureUrl(joinedRoomBase(roomId), room?.state?.picture)} preview={props.group.bulletin} unread={room?.unread ?? 0} at={room?.lastEntry?.at} />;
}
