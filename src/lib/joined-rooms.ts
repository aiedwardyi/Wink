// Rooms this PC joined elsewhere. Each "joined" frame names the room that changed.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";

import { postedFiles } from "../../shared/room-media";
import { useChatPreview } from "./chat-preview";
import { keepUnchanged } from "./keep-unchanged";
import { orderedReads } from "./ordered-reads";
import { joinedRoomBase, type JoinedEntry, type JoinedView, type RoomFile } from "./team-rooms";

export type JoinedRoomDetail = JoinedView & { entries: JoinedEntry[]; hasMore?: boolean; noticeEntry?: JoinedEntry };
let lastDetail: { roomId: string; detail: JoinedRoomDetail | null } | undefined;
const detailWatchers = new Set<() => void>();
/** The group last shown, for the page's next start: its lines and names, not what goes on in it now. */
export function joinedRoomToKeep(tail: number): JoinedRoomDetail | undefined {
  if (!lastDetail?.detail) return undefined;
  const { roomId, status, me, state, noticeEntry, entries, hasMore } = lastDetail.detail;
  return { roomId, status, link: null, me, state, noticeEntry, entries: entries.slice(-tail), hasMore: hasMore || entries.length > tail };
}
/** Shown until this PC's own read answers. */
export function restoreJoinedRoom(detail: JoinedRoomDetail | undefined): void {
  if (detail) lastDetail ??= { roomId: detail.roomId, detail: { ...detail, canReact: undefined } };
}
const emitDetail = () => { for (const watcher of [...detailWatchers]) watcher(); };
const watchDetail = (watcher: () => void) => {
  detailWatchers.add(watcher);
  return () => void detailWatchers.delete(watcher);
};

/** Rows in one page of a room. */
export const PAGE = 200;

type Listener = (roomId: string | null) => void | Promise<void>;

const listeners = new Set<Listener>();
let listMounts = 0;

function follow(listener: Listener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

type SharedFile = RoomFile & { at: number; sender?: string };

/** The open chat already has the last page while this PC reads its whole list. */
export function heldJoinedFiles(roomId: string): SharedFile[] {
  const room = lastDetail?.roomId === roomId ? lastDetail.detail : null;
  if (room?.status !== "joined" || room.gone) return [];
  return postedFiles(room.entries);
}

export function useJoinedFileMark(roomId: string | undefined) {
  return useSyncExternalStore(watchDetail, () => {
    if (!roomId || lastDetail?.roomId !== roomId) return undefined;
    return lastDetail.detail?.entries.findLast((entry) => entry.files?.length || entry.links)?.id;
  });
}

export function followJoinedFiles(roomId: string, show: (files: SharedFile[]) => void) {
  const reads = orderedReads();
  const load = async (changed: string | null) => {
    if (changed !== null && changed !== roomId) return;
    const answer = await reads.read(`${joinedRoomBase(roomId)}/files`).catch(() => null);
    if (answer?.status === 200) show(answer.body.files);
    else if (answer?.status === 403 || answer?.status === 404) show([]);
  };
  void load(roomId);
  const stop = follow(load);
  return () => { stop(); reads.drop(); };
}

/** The store's live stream feeds this, so a page holds one stream: a room id names the room that changed, null reloads them all. */
export function noteJoinedFrame(roomId: string | null) {
  if (listMounts) void loadRooms();
  for (const each of [...listeners]) void each(roomId);
}

/** Resolves once every open view of the room has read it again. */
export const readJoinedRoom = (roomId: string | null) => Promise.all([...listeners].map((each) => each(roomId)));

/** Reads without an answer yet, and whether they failed. */
const unanswered = new Map<() => void, boolean>();

/** The live stream opened: a read that failed is asked again, and after a lost link one that hangs too. */
export function askJoinedAgain(lost: boolean) {
  for (const [ask, failed] of [...unanswered]) if (failed || lost) ask();
}

const NONE: JoinedView[] = [];
let rooms: JoinedView[] = NONE;
const watchers = new Set<() => void>();
const listReads = orderedReads();

function publish(next: JoinedView[]) {
  const kept = keepUnchanged(rooms, next);
  if (kept === rooms) return;
  rooms = kept;
  for (const watcher of [...watchers]) watcher();
}

async function loadRooms() {
  unanswered.set(loadRooms, false);
  try {
    const answer = await listReads.read("/api/joined/rooms");
    if (answer?.status === 200 && Array.isArray(answer.body?.rooms)) {
      const { body } = answer;
      if (lastDetail && !body.rooms.some((room: JoinedView) => room.roomId === lastDetail!.roomId)) {
        lastDetail = undefined;
        emitDetail();
      }
      publish(body.rooms);
      unanswered.delete(loadRooms);
    } else if (answer) unanswered.set(loadRooms, true);
  } catch {
    unanswered.set(loadRooms, true);
  }
}

/** The room a join just returned, ahead of its first frame. */
export function noteJoinedRoom(room: JoinedView) {
  if (lastDetail?.roomId === room.roomId && lastDetail.detail === null) {
    lastDetail = undefined;
    emitDetail();
  }
  publish([...rooms.filter((each) => each.roomId !== room.roomId), room]);
}

export function forgetJoinedRoom(roomId: string) {
  listReads.drop();
  if (lastDetail?.roomId === roomId) {
    lastDetail = undefined;
    emitDetail();
  }
  publish(rooms.filter((each) => each.roomId !== roomId));
}

export const watchJoinedRooms = (watcher: () => void) => {
  watchers.add(watcher);
  return () => void watchers.delete(watcher);
};

/** True until the list is read. */
export const holdsJoinedRoom = (roomId: string) => rooms === NONE || rooms.some((room) => room.roomId === roomId);

export function useJoinedRooms(): JoinedView[] {
  useEffect(() => {
    if (listMounts++ === 0) void loadRooms();
    return () => void listMounts--;
  }, []);
  return useLoadedJoinedRooms();
}

/** The list as last loaded; never starts a load. */
export function useLoadedJoinedRooms(): JoinedView[] {
  return useSyncExternalStore(watchJoinedRooms, () => rooms);
}

/** The active joined room detail if already loaded by its view, otherwise its summary; never starts a load. */
export function useActiveJoinedRoom(roomId: string): JoinedView | undefined {
  const detail = useSyncExternalStore(watchDetail, () => (lastDetail?.roomId === roomId ? lastDetail.detail : undefined), () => undefined);
  const summary = useLoadedJoinedRooms().find((room) => room.roomId === roomId);
  return detail === null ? undefined : detail ?? summary;
}

/** undefined while loading, null once this PC no longer holds the room. `beforeOlder` runs just before a page of older rows lands.
 * While `atEnd` is false the room is asked for by the oldest row on screen, not by count, so new lines never push out a row being read. */
export function useJoinedRoom(roomId: string, limit = PAGE, beforeOlder?: RefObject<(() => void) | null>, failedOlder?: RefObject<(() => void) | null>, atEnd?: RefObject<boolean>): JoinedRoomDetail | null | undefined {
  const preview = useChatPreview();
  const summaries = useLoadedJoinedRooms();
  const summary = summaries.find((room) => room.roomId === roomId);
  const empty = useMemo(() => summary ? { ...summary, entries: [] } : undefined, [summary]);
  const [room, setRoom] = useState(() => lastDetail?.roomId === roomId ? lastDetail : undefined);
  const oldest = useRef<{ roomId: string; seq?: number }>(room?.detail ? { roomId, seq: room.detail.entries[0]?.seq } : undefined);
  useEffect(() => {
    if (preview) return;
    const reads = orderedReads();
    const load = async (): Promise<void> => {
      const held = oldest.current?.roomId === roomId ? oldest.current.seq : undefined;
      const query = new URLSearchParams();
      if (limit !== PAGE) query.set("limit", String(limit));
      // Only a read that asked for the older page can tell that it did not come.
      const paging = Boolean(beforeOlder?.current);
      const failed = () => { if (paging) failedOlder?.current?.(); };
      // An older page is asked for by its place too, so lines that land meanwhile cannot push it out.
      const from = held && atEnd && (paging ? Math.max(1, held - PAGE) : atEnd.current ? undefined : held);
      if (from) query.set("from", String(from));
      const search = String(query);
      unanswered.set(load, false);
      try {
        const answer = await reads.read(`/api/joined/rooms/${roomId}${search && `?${search}`}`);
        if (!answer) return;
        const { status, body } = answer;
        unanswered.delete(load);
        if (status === 200 && body?.room) {
          const entries: JoinedEntry[] = Array.isArray(body.room.entries) ? body.room.entries : [];
          const seq = entries[0]?.seq;
          // Asked for at the newest line, answered after the reader left it: ask again for the rows now being read.
          if (!from && atEnd?.current === false && held && seq !== undefined && seq > held) return void load();
          if (oldest.current?.roomId === roomId && seq !== undefined && seq < (oldest.current.seq ?? 0)) beforeOlder?.current?.();
          else failed();
          oldest.current = { roomId, seq };
          const before = lastDetail?.roomId === roomId ? lastDetail.detail ?? undefined : undefined;
          const detail = keepUnchanged<JoinedRoomDetail>(before, { ...body.room, entries: entries.slice(-PAGE), hasMore: body.room.hasMore === true || entries.length > PAGE });
          if (detail !== before) {
            lastDetail = { roomId, detail };
            emitDetail();
          }
          setRoom((shown) => {
            const held = shown?.roomId === roomId ? shown.detail ?? undefined : undefined;
            const next = keepUnchanged<JoinedRoomDetail>(held, body.room);
            return next === held ? shown : { roomId, detail: next };
          });
        } else {
          failed();
          if (status !== 404) return void unanswered.set(load, true);
          lastDetail = { roomId, detail: null };
          emitDetail();
          setRoom(lastDetail);
        }
      } catch {
        failed();
        unanswered.set(load, true);
      }
    };
    void load();
    const stop = follow((changed) => {
      if (changed === null || changed === roomId) return load();
    });
    return () => {
      stop();
      unanswered.delete(load);
      reads.drop();
    };
  }, [roomId, limit, beforeOlder, failedOlder, atEnd, preview]);
  return room?.roomId === roomId ? room.detail : preview ? empty : undefined;
}
