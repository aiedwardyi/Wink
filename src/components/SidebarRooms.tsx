import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { roomAuthorIsMine } from "../../shared/room-routing";

import { useI18n } from "@/lib/i18n";
import { useJoinedRooms, useLoadedJoinedRooms } from "@/lib/joined-rooms";
import { loadJoinedRoomLayout, ROOM_LAYOUT_EVENT, saveJoinedRoomLayout, type JoinedRoomLayout } from "@/lib/sidebar-order";
import { joinedPhase, joinedRoomBase, joinedRoomIdOf, joinedSelection, roomPictureUrl } from "@/lib/team-rooms";
import { useStore, type Group } from "@/state/store";

import { GroupListItem } from "./SidebarConversations";

export function useSidebarRooms() {
  const { t } = useI18n();
  const { state, dispatch, originalRank } = useStore();
  const rooms = useJoinedRooms();
  const [layout, setLayout] = useState(loadJoinedRoomLayout);
  // One drop can patch several joined rooms before the next render.
  const latest = useRef(layout);
  latest.current = layout;
  useEffect(() => {
    const changed = (event: Event) => setLayout((event as CustomEvent<JoinedRoomLayout>).detail);
    window.addEventListener(ROOM_LAYOUT_EVENT, changed);
    return () => window.removeEventListener(ROOM_LAYOUT_EVENT, changed);
  }, []);
  // Sidebar models only; joined rooms never enter the application store.
  const groups = useMemo<Group[]>(() => rooms.map((room) => {
    const phase = joinedPhase(room);
    const last = room.lastEntry;
    const preview = phase === "removed" ? t("teamRoom.removed") : phase === "left" ? t("teamRoom.left") : last ? t(roomAuthorIsMine(last.author, room.me) ? "chrome.youPrefix" : "chrome.speakerPrefix", {
      name: last.author.kind === "host" ? room.state?.host ?? last.author.name : last.author.name, text: last.text || last.files?.map((file) => file.name).join(", ") || "",
    }) : (room.state?.host ?? "");
    return {
      id: joinedSelection(room.roomId), threadId: joinedSelection(room.roomId),
      name: room.state?.roomName ?? "", memberIds: [], messages: [], bulletin: preview, createdAt: 0, unread: false,
      defaultResponder: { kind: "everyone" }, ...layout[room.roomId],
    };
  }), [rooms, layout, t]);
  const allGroups = useMemo(() => [...state.groups, ...groups], [state.groups, groups]);
  const merged = useMemo(() => ({ ...state, groups: allGroups }), [state, allGroups]);
  const patch = useCallback<typeof dispatch>((action) => {
    const id = action.type === "patchGroup" ? joinedRoomIdOf(action.groupId) : null;
    if (id && action.type === "patchGroup") {
      const next = { ...latest.current, [id]: { ...latest.current[id], ...action.patch } };
      latest.current = next;
      setLayout(next);
      saveJoinedRoomLayout(next);
    } else dispatch(action);
  }, [dispatch]);
  return { state: merged, dispatch: patch, originalRank };
}

export function SidebarGroupListItem(props: ComponentProps<typeof GroupListItem>) {
  const roomId = joinedRoomIdOf(props.group.id);
  const room = useLoadedJoinedRooms().find((each) => each.roomId === roomId);
  if (roomId === null) return <GroupListItem {...props} />;
  return <GroupListItem {...props} joined picture={roomPictureUrl(joinedRoomBase(roomId), room?.state?.picture)} preview={props.group.bulletin} unread={room?.unread ?? 0} at={room?.lastEntry?.at} />;
}
