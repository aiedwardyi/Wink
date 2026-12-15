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

async function read(path: string): Promise<{ status: number; body: any }> {
  const res = await fetchResponse(path);
  return { status: res.status, body: await responseBody(res) };
}

const NONE: JoinedView[] = [];
let rooms: JoinedView[] = NONE;
const watchers = new Set<() => void>();
let loads = 0;
let shown = 0;

function publish(next: JoinedView[]) {
  rooms = next;
  for (const watcher of [...watchers]) watcher();
}

// An older answer still shows when it beats the newer read. Dropping it left a busy room on its old rows.
async function loadRooms() {
  const load = ++loads;
  try {
    const { status, body } = await read("/api/joined/rooms");
    if (load > shown && status === 200 && Array.isArray(body?.rooms)) {
      shown = load;
      if (lastDetail && !body.rooms.some((room: JoinedView) => room.roomId === lastDetail!.roomId)) lastDetail = undefined;
      publish(body.rooms);
    }
  } catch {
    // the next frame or reconnect reloads
  }
}

/** The room a join just returned, ahead of its first frame. */
export function noteJoinedRoom(room: JoinedView) {
  if (lastDetail?.roomId === room.roomId && lastDetail.detail === null) lastDetail = undefined;
  publish([...rooms.filter((each) => each.roomId !== room.roomId), room]);
}

export function forgetJoinedRoom(roomId: string) {
  shown = ++loads;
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

/** undefined while loading, null once this PC no longer holds the room. `beforeOlder` runs just before a page of older rows lands. While `atEnd` is false, a reload keeps every row the reader has open. */
export function useJoinedRoom(roomId: string, limit = 200, beforeOlder?: RefObject<(() => void) | null>, atEnd?: RefObject<boolean>): JoinedRoomDetail | null | undefined {
  const preview = useChatPreview();
  const summaries = useLoadedJoinedRooms();
  const summary = summaries.find((room) => room.roomId === roomId);
  const empty = useMemo(() => summary ? { ...summary, entries: [] } : undefined, [summary]);
  const [room, setRoom] = useState(() => lastDetail?.roomId === roomId ? lastDetail : undefined);
  const oldest = useRef<{ roomId: string; seq?: number }>(room?.detail ? { roomId, seq: room.detail.entries[0]?.seq } : undefined);
  useEffect(() => {
    if (preview) return;
    let alive = true;
    let loadsHere = 0;
    let shownHere = 0;
    const load = async () => {
      const load = ++loadsHere;
      const query = new URLSearchParams();
      if (limit !== 200) query.set("limit", String(limit));
      if (atEnd?.current === false && oldest.current?.roomId === roomId && oldest.current.seq) {
        // An older page is asked for by its place, so lines that land meanwhile cannot push it out.
        query.set("from", String(Math.max(1, oldest.current.seq - (beforeOlder?.current ? 200 : 0))));
      }
      try {
        const { status, body } = await read(`/api/joined/rooms/${roomId}${String(query) && `?${query}`}`);
        if (!alive || load <= shownHere) return;
        shownHere = load;
        if (status === 200 && body?.room) {
          const entries: JoinedEntry[] = Array.isArray(body.room.entries) ? body.room.entries : [];
          const seq = entries[0]?.seq;
          if (beforeOlder?.current && oldest.current?.roomId === roomId && seq !== undefined && seq < (oldest.current.seq ?? 0)) {
            beforeOlder.current();
            beforeOlder.current = null;
          }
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
    };
    void load();
    const stop = follow((changed) => {
      if (changed === null || changed === roomId) void load();
    });
    return () => {
      alive = false;
      stop();
    };
  }, [roomId, limit, beforeOlder, atEnd, preview]);
  return room?.roomId === roomId ? room.detail : preview ? empty : undefined;
}
