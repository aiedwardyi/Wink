// The host's people-only room: the shared transcript and a composer; the side pane's People tab holds People and Bots.
import { useCallback, useMemo, useRef, useState } from "react";

import { CHAT_COLUMN_CLASS } from "@/lib/chat-column";
import { cn } from "@/lib/cn";
import { groupDraftId } from "@/lib/drafts";
import { DRAWER_HEADER_LEFT, DRAWER_HEADER_RIGHT } from "@/lib/drawer-button";
import { useI18n } from "@/lib/i18n";
import { useOlderMessages } from "@/lib/message-pages";
import { useSidebarSide } from "@/lib/sidebar-preferences";
import { useSkin } from "@/lib/skins";
import { hostActivity } from "@/lib/activity-pages";
import { useOfflineJobs } from "@/lib/use-offline-jobs";
import { useHelperReceipts } from "@/lib/use-helper-receipts";
import { helperJobs, roomAway, type GroupJobsInput } from "@/lib/group-jobs";
import { hostLines, hostRoomBase, reactionNames, roomHostSeats, roomMentionPeople, roomNoticeText, roomPeople, roomPhotoBase, roomPictureUrl, roomTeamBots, setHostNotice, type TeamRoom } from "@/lib/team-rooms";
import { useStore } from "@/state/store";

import { AppErrorBanner } from "./AppErrorBanner";
import { roomCallBot, useCallControls } from "./CallControls";
import { ChatScene, sceneOf } from "./ChatScene";
import { ReconnectingCue } from "./ReconnectingCue";
import { ShowPaneButton } from "./ShowPaneButton";
import { RoomPicture } from "./RoomPicture";
import { RoomTitle } from "./RoomTitle";
import { TeamRoomComposer, TeamRoomStatus, useTeamRoomReply } from "./TeamRoomComposer";
import { PlayBar } from "./PlayBar";
import { TeamRoomTranscript } from "./TeamRoomRow";
import { buildPeopleRoster, type MentionPeer, type PeopleRosterIdentity, type ShownRun } from "./WorkerRows";

const NO_RUNS: ShownRun[] = [];
const NO_ONLINE: string[] = [];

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
  const draftId = groupDraftId(group);
  const [heldSlot, setHeldSlot] = useState<HTMLDivElement | null>(null);
  const { replyTo, selectReply, clearReply, consumeReply, restoreReply } = useTeamRoomReply(base, draftId, group.messages);
  const people = roomPeople(group);
  const names = useMemo(() => reactionNames(people, host, teamBots), [people, host, teamBots]);
  const noticeEntry = group.notice?.entryId;
  const missing = Boolean(group.room && "missing" in group.room);
  const skin = useSkin();
  const scene = sceneOf(skin);
  const sceneSend = useRef<(() => void) | null>(null);
  const call = useCallControls(roomCallBot(state.bots), hidden, { id: group.hosted.roomId, kind: "host", name: group.name });
  const jumpRef = useRef<((id: string | null) => void) | null>(null);
  const room = group.room && "people" in group.room ? group.room : undefined;
  const hostName = host ?? "";
  const online = room ? room.online ?? NO_ONLINE : undefined;
  const offline = useOfflineJobs(group);
  const helpers = useHelperReceipts(group.helpers, group.threadId);
  const helperRows = useMemo(() => {
    if (!helpers?.length) return;
    return helperJobs({ helpers, bots: teamBots, people: room?.people ?? [], host: hostName, me: { id: "host", host: true }, online });
  }, [helpers, room?.people, teamBots, hostName, online]);
  const readMembers = useCallback(() => ({
    bots: teamBots,
    people: room?.people ?? [],
    host: hostName,
    hostSeats: room?.hostSeats,
    removed: room?.removed,
    me: { id: "host", host: true },
    working: room?.working ?? [],
    online,
  }), [teamBots, room, hostName, online]);
  const away = useMemo(() => roomAway({ ...readMembers(), answers: group.defaultResponder, heard: group.messages.at(-1)?.at }, () => hostActivity(group.threadId, group.messages, hostName).lines), [readMembers, group.defaultResponder, group.threadId, group.messages, hostName]);
  const readJobs = useCallback((): GroupJobsInput => ({
    ...hostActivity(group.threadId, group.messages, hostName, group.hasMore, group.hosted.roomId),
    ...readMembers(),
    name: group.name,
    plans: group.plans,
    offline,
    helpers,
    answers: group.defaultResponder,
  }), [group, hostName, readMembers, offline, helpers]);
  const picture = roomPictureUrl(base, group.picture);
  const face = useMemo(() => (picture ? { picture } : undefined), [picture]);
  const photoBase = roomPhotoBase(group.hosted.roomId);
  const myPhoto = state.config?.profile?.avatarUrl;
  const rosterIdentity = useMemo<PeopleRosterIdentity>(() => ({
    working: room?.working,
    photos: { base: photoBase, mine: myPhoto },
    name: group.name,
    face,
    teamBots,
    people: room?.people,
    host: hostName,
    hostSeats: room?.hostSeats,
    removed: room?.removed,
    online,
    directory: state.bots,
    instances: state.instances,
    t,
  }), [room?.working, photoBase, myPhoto, group.name, face, teamBots, room?.people, hostName, room?.hostSeats, room?.removed, online, state.bots, state.instances, t]);
  const readRoster = useCallback(() => buildPeopleRoster({ ...rosterIdentity, room: readMembers() }), [rosterIdentity, readMembers]);
  const mentionRef = useRef<((peer: MentionPeer) => void) | null>(null);
  const peopleTarget = useMemo(() => ({ kind: "host" as const, groupId: group.id }), [group.id]);
  const onMention = useCallback((peer: MentionPeer) => { mentionRef.current?.(peer); }, []);
  const workers = useMemo(() => ({
    name: group.name,
    runs: NO_RUNS,
    jobs: { read: readJobs, onJump: (id: string) => jumpRef.current?.(id) },
    helpers: helperRows,
    face,
    readRoster,
    rosterIdentity,
    peopleTarget,
    onMention: missing ? undefined : onMention,
  }), [group.name, readJobs, helperRows, face, readRoster, rosterIdentity, peopleTarget, missing, onMention]);
  const working = Boolean(group.busyBotId || group.botChain || room?.working?.length);
  return (
    <main data-team-room="host" data-scene={scene} className="relative flex h-full min-w-0 flex-1 flex-col bg-app">
      {scene && <ChatScene scene={scene} skin={skin} working={working} threadId={group.threadId} hidden={hidden} sendRef={sceneSend} />}
      <div className={cn("flex items-center justify-between px-5 py-3", sidebarOnRight ? DRAWER_HEADER_RIGHT : DRAWER_HEADER_LEFT)}>
        <RoomTitle name={group.name} threadId={group.threadId} picture={!missing && <RoomPicture key={group.id} src={picture} />} guests={group.visitors} disabled={missing} />
        {!missing && (
          <div data-no-swipe className="flex shrink-0 items-center gap-1">
            <ShowPaneButton threadId={group.threadId} workers={workers} />
          </div>
        )}
      </div>
      <PlayBar />
      <AppErrorBanner />
      <ReconnectingCue />
      <TeamRoomTranscript threadId={group.threadId} key={base} heldRef={setHeldSlot} jumpRef={jumpRef} working={working && !hidden} lines={lines} mine={(line) => line.author.kind === "host"} base={base} label={t("chat.roomAria", { name: group.name })} hasMore={group.hasMore} loadOlder={loadOlder} people={roomPeople(group)} hostName={state.config?.profile?.name} onReply={selectReply}
        joins={room?.joins}
        photoBase={photoBase}
        reactionNames={names}
        onReact={(message, emoji) => dispatch({ type: "toggleReaction", threadId: group.threadId, messageId: message.id, emoji, message })}
        notice={{ entryId: noticeEntry, text: roomNoticeText(group), canUnpin: true, set: (entryId) => void setHostNotice(group.id, entryId).catch(() => {}) }}
        empty={missing ? undefined : { name: group.name, members: [state.config?.profile?.name ?? "", ...roomPeople(group).map((person) => person.name)].filter(Boolean), picture: roomPictureUrl(base, group.picture) }}
      />
      <div className={cn("w-full shrink-0", CHAT_COLUMN_CLASS)}>
        {missing ? <TeamRoomStatus text={t("teamRoom.unavailable")} /> : <TeamRoomComposer key={group.id} name={group.name} guests={Boolean(group.visitors)} base={base} draftId={draftId} oldDraftId={group.id} heldSlot={heldSlot} people={composerPeople} bots={teamBots} replyTo={replyTo} onClearReply={clearReply} onConsumeReply={consumeReply} onRestoreReply={restoreReply} onSend={() => { jumpRef.current?.(null); sceneSend.current?.(); }} chain={group.botChain} onStop={group.botChain || group.stoppable ? () => dispatch({ type: "interruptGroup", groupId: group.id }) : undefined} call={call} mentionRef={mentionRef} away={away} />}
        {!missing && skin === "multiplexer" && <div aria-hidden="true" className="term-status" data-term-window={group.name} />}
      </div>
    </main>
  );
}
