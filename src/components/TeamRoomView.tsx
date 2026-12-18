// The host's people-only room: the shared transcript and a composer; Room details holds People and Bots.
import { useCallback, useMemo, useRef } from "react";

import { CHAT_COLUMN_CLASS } from "@/lib/chat-column";
import { cn } from "@/lib/cn";
import { DRAWER_HEADER_LEFT, DRAWER_HEADER_RIGHT } from "@/lib/drawer-button";
import { useI18n } from "@/lib/i18n";
import { useOlderMessages } from "@/lib/message-pages";
import { useSidebarSide } from "@/lib/sidebar-preferences";
import { useSkin } from "@/lib/skins";
import { hostActivity } from "@/lib/activity-pages";
import { useOfflineJobs } from "@/lib/use-offline-jobs";
import { useHelperReceipts } from "@/lib/use-helper-receipts";
import { helperJobs, type GroupJobsInput } from "@/lib/group-jobs";
import { hostLines, hostRoomBase, reactionNames, roomHostSeats, roomMentionPeople, roomNoticeText, roomPeople, roomPictureUrl, roomTeamBots, setHostNotice, type TeamRoom } from "@/lib/team-rooms";
import { useStore } from "@/state/store";

import { AppErrorBanner } from "./AppErrorBanner";
import { roomCallBot, useCallControls } from "./CallControls";
import { ChatScene, sceneOf } from "./ChatScene";
import { ReconnectingCue } from "./ReconnectingCue";
import { ShowPaneButton } from "./ShowPaneButton";
import { RoomAlertsBell } from "./RoomAlertsBell";
import { RoomPicture } from "./RoomPicture";
import { RoomTitle } from "./RoomTitle";
import { TeamRoomComposer, TeamRoomStatus, useTeamRoomReply } from "./TeamRoomComposer";
import { PlayBar } from "./PlayBar";
import { TeamRoomTranscript } from "./TeamRoomRow";
import type { ShownRun } from "./WorkerRows";

const NO_RUNS: ShownRun[] = [];

export function TeamRoomView({ group, hidden = false }: { group: TeamRoom; hidden?: boolean }) {
  const { t } = useI18n();
  const { state, dispatch } = useStore();
  const loadOlder = useOlderMessages(dispatch, group.threadId, group.messages[0]?.id, group.hasMore);
  const sidebarOnRight = useSidebarSide() === "right";
  const teamBots = roomTeamBots(group);
  const host = state.config?.profile?.name;
  const composerPeople = roomMentionPeople(roomPeople(group), roomHostSeats(group)?.length ? host || t("teamRoom.host") : undefined);
  const lines = useMemo(() => hostLines(group.messages, teamBots), [group.messages, teamBots]);
  const base = hostRoomBase(group.hosted.roomId);
  const { replyTo, selectReply, clearReply, consumeReply, restoreReply } = useTeamRoomReply(base, group.id, group.messages);
  const names = useMemo(() => reactionNames(roomPeople(group)), [group]);
  const noticeEntry = group.notice?.entryId;
  const missing = Boolean(group.room && "missing" in group.room);
  const skin = useSkin();
  const scene = sceneOf(skin);
  const sceneSend = useRef<(() => void) | null>(null);
  const call = useCallControls(roomCallBot(state.bots), hidden, { id: group.hosted.roomId, kind: "host", name: group.name });
  const jumpRef = useRef<((id: string | null) => void) | null>(null);
  const offline = useOfflineJobs(group);
  const helpers = useHelperReceipts(group.helpers, group.threadId);
  const helperRows = useMemo(() => {
    if (!helpers?.length) return;
    const room = group.room && "people" in group.room ? group.room : undefined;
    return helperJobs({ helpers, bots: teamBots, people: room?.people ?? [], host: host ?? "", me: { id: "host", host: true }, online: room ? room.online ?? [] : undefined });
  }, [helpers, group.room, teamBots, host]);
  const readJobs = useCallback((): GroupJobsInput => {
    const room = group.room && "people" in group.room ? group.room : undefined;
    return {
      ...hostActivity(group.threadId, group.messages, host ?? "", group.hasMore),
      name: group.name, plans: group.plans,
      offline,
      helpers,
      bots: teamBots,
      answers: group.defaultResponder,
      people: room?.people ?? [],
      host: host ?? "",
      me: { id: "host", host: true },
      working: room?.working ?? [],
      online: room ? room.online ?? [] : undefined,
    };
  }, [group, teamBots, host, offline, helpers]);
  const picture = roomPictureUrl(base, group.picture);
  const workers = useMemo(() => ({ name: group.name, runs: NO_RUNS, jobs: { read: readJobs, onJump: (id: string) => jumpRef.current?.(id) }, helpers: helperRows, face: picture ? { picture } : undefined }), [group.name, readJobs, helperRows, picture]);
  return (
    <main data-team-room="host" data-scene={scene} className="relative flex h-full min-w-0 flex-1 flex-col bg-app">
      {scene && <ChatScene scene={scene} skin={skin} working={Boolean(group.busyBotId || group.botChain)} threadId={group.threadId} hidden={hidden} sendRef={sceneSend} />}
      <div className={cn("flex items-center justify-between px-5 py-3", sidebarOnRight ? DRAWER_HEADER_RIGHT : DRAWER_HEADER_LEFT)}>
        <RoomTitle name={group.name} picture={!missing && <RoomPicture key={group.id} src={picture} />} disabled={missing} />
        {!missing && (
          <div data-no-swipe className="flex shrink-0 items-center gap-1">
            <RoomAlertsBell chat={group.id} />
            <ShowPaneButton threadId={group.threadId} workers={workers} />
          </div>
        )}
      </div>
      <PlayBar />
      <AppErrorBanner />
      <ReconnectingCue />
      <TeamRoomTranscript threadId={group.threadId} key={base} jumpRef={jumpRef} lines={lines} mine={(line) => line.author.kind === "host"} base={base} label={t("chat.roomAria", { name: group.name })} hasMore={group.hasMore} loadOlder={loadOlder} people={roomPeople(group)} hostName={state.config?.profile?.name} onReply={selectReply}
        reactionNames={names}
        onReact={(message, emoji) => dispatch({ type: "toggleReaction", threadId: group.threadId, messageId: message.id, emoji, message })}
        notice={{ entryId: noticeEntry, text: roomNoticeText(group), canUnpin: true, set: (entryId) => void setHostNotice(group.id, entryId).catch(() => {}) }}
        empty={missing ? undefined : { name: group.name, members: [state.config?.profile?.name ?? "", ...roomPeople(group).map((person) => person.name)].filter(Boolean), picture: roomPictureUrl(base, group.picture) }}
      />
      <div className={cn("w-full shrink-0", CHAT_COLUMN_CLASS)}>
        {missing ? <TeamRoomStatus text={t("teamRoom.unavailable")} /> : <TeamRoomComposer key={group.id} name={group.name} base={base} draftId={group.id} people={composerPeople} bots={teamBots} replyTo={replyTo} onClearReply={clearReply} onConsumeReply={consumeReply} onRestoreReply={restoreReply} onSend={() => { jumpRef.current?.(null); sceneSend.current?.(); }} chain={group.botChain} onStop={group.botChain ? () => dispatch({ type: "interruptGroup", groupId: group.id }) : undefined} call={call} />}
      </div>
    </main>
  );
}
