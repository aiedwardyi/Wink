// Rooms this PC joined elsewhere. Each "joined" frame names the room that changed.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";

import { fetchResponse, responseBody } from "./api-request";
import { useChatPreview } from "./chat-preview";
import type { JoinedEntry, JoinedView } from "./team-rooms";

export type JoinedRoomDetail = JoinedView & { entries: JoinedEntry[]; hasMore?: boolean; noticeEntry?: JoinedEntry };
let lastDetail: { roomId: string; detail: JoinedRoomDetail | null } | undefined;

type Listener = (roomId: string | null) => void;

const listeners = new Set<Listener>();
let listMounts = 0;

function follow(listener: Listener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** The store's live stream feeds this, so a page holds one stream: a room id names the room that changed, null reloads them all. */
export function noteJoinedFrame(roomId: string | null) {
  if (listMounts) void loadRooms();
  for (const each of [...listeners]) each(roomId);
}

/** One read at a time, and one more when a change lands during it. Dropping the older read left a busy room on its old rows. */
function catchUp(load: () => Promise<void>): () => Promise<void> {
  let reading = false;
  let changed = false;
  return async () => {
    changed = true;
    if (reading) return;
    reading = true;
    try {
      while (changed) {
        changed = false;
        await load();
      }
    } finally {
      reading = false;
    }
  };
}

async function read(path: string): Promise<{ status: number; body: any }> {
  const res = await fetchResponse(path);
  return { status: res.status, body: await responseBody(res) };
}

const NONE: JoinedView[] = [];
let rooms: JoinedView[] = NONE;
const watchers = new Set<() => void>();
let loads = 0;

function publish(next: JoinedView[]) {
  rooms = next;
  for (const watcher of [...watchers]) watcher();
}

const loadRooms = catchUp(async () => {
  const load = loads;
  try {
    const { status, body } = await read("/api/joined/rooms");
    if (load === loads && status === 200 && Array.isArray(body?.rooms)) {
      if (lastDetail && !body.rooms.some((room: JoinedView) => room.roomId === lastDetail!.roomId)) lastDetail = undefined;
      publish(body.rooms);
    }
  } catch {
    // the next frame or reconnect reloads
  }
});

/** The room a join just returned, ahead of its first frame. */
export function noteJoinedRoom(room: JoinedView) {
  if (lastDetail?.roomId === room.roomId && lastDetail.detail === null) lastDetail = undefined;
  publish([...rooms.filter((each) => each.roomId !== room.roomId), room]);
}

export function forgetJoinedRoom(roomId: string) {
  ++loads;
  if (lastDetail?.roomId === roomId) lastDetail = undefined;
  publish(rooms.filter((each) => each.roomId !== roomId));
}

const watch = (watcher: () => void) => {
  watchers.add(watcher);
  return () => void watchers.delete(watcher);
};

export function useJoinedRooms(): JoinedView[] {
  useEffect(() => {
    if (listMounts++ === 0) void loadRooms();
    return () => void listMounts--;
  }, []);
  return useLoadedJoinedRooms();
}

/** The list as last loaded; never starts a load. */
export function useLoadedJoinedRooms(): JoinedView[] {
  return useSyncExternalStore(watch, () => rooms);
}

/** undefined while loading, null once this PC no longer holds the room. `beforeOlder` runs just before a page of older rows lands. */
export function useJoinedRoom(roomId: string, limit = 200, beforeOlder?: RefObject<(() => void) | null>): JoinedRoomDetail | null | undefined {
  const preview = useChatPreview();
  const summaries = useLoadedJoinedRooms();
  const summary = summaries.find((room) => room.roomId === roomId);
  const empty = useMemo(() => summary ? { ...summary, entries: [] } : undefined, [summary]);
  const [room, setRoom] = useState(() => lastDetail?.roomId === roomId ? lastDetail : undefined);
  const oldest = useRef<{ roomId: string; seq?: number }>(room?.detail ? { roomId, seq: room.detail.entries[0]?.seq } : undefined);
  useEffect(() => {
    if (preview) return;
    let alive = true;
    const load = catchUp(async () => {
      if (!alive) return;
      try {
        const { status, body } = await read(`/api/joined/rooms/${roomId}${limit === 200 ? "" : `?limit=${limit}`}`);
        if (!alive) return;
        if (status === 200 && body?.room) {
          const entries: JoinedEntry[] = Array.isArray(body.room.entries) ? body.room.entries : [];
          const seq = entries[0]?.seq;
          if (oldest.current?.roomId === roomId && seq !== undefined && seq < (oldest.current.seq ?? 0)) beforeOlder?.current?.();
          oldest.current = { roomId, seq };
          lastDetail = { roomId, detail: { ...body.room, entries: entries.slice(-200), hasMore: body.room.hasMore === true || entries.length > 200 } };
          setRoom({ roomId, detail: body.room });
        } else if (status === 404) {
          lastDetail = { roomId, detail: null };
          setRoom(lastDetail);
        }
      } catch {
        // keep what is on screen; the next frame reloads
      }
    });
    void load();
    const stop = follow((changed) => {
      if (changed === null || changed === roomId) void load();
    });
    return () => {
      alive = false;
      stop();
    };
  }, [roomId, limit, beforeOlder, preview]);
  return room?.roomId === roomId ? room.detail : preview ? empty : undefined;
}
