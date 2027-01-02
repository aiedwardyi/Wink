// A room joined on someone else's Wink. Only its lines and files reach this screen.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { hostBotWorks } from "../../shared/bot-sharing";
import { fromMember, roomAuthorIsMine } from "../../shared/room-routing";

import { request } from "@/lib/api-request";
import { CHAT_COLUMN_CLASS } from "@/lib/chat-column";
import { useChatPreview } from "@/lib/chat-preview";
import { cn } from "@/lib/cn";
import { noteChatShown } from "@/lib/cold-open-timing";
import { DRAWER_HEADER_LEFT, DRAWER_HEADER_RIGHT } from "@/lib/drawer-button";
import { localeTag, useI18n } from "@/lib/i18n";
import { PAGE, useJoinedRoom } from "@/lib/joined-rooms";
import { useSidebarSide } from "@/lib/sidebar-preferences";
import { useSkin } from "@/lib/skins";
import { hasRoomPresence, useOfflineJobs } from "@/lib/use-offline-jobs";
import { useAskAgain } from "@/lib/use-when-back";
import { useHelperReceipts } from "@/lib/use-helper-receipts";
import { DEFAULT_MAUS_COLOR, type MausColor } from "@/lib/mascot";
import { workStart } from "@/lib/turn-origin";
import { joinedActivity, withOwnAsks } from "@/lib/activity-pages";
import { helperJobs, roomAway, roomByName, type GroupJobsInput } from "@/lib/group-jobs";
import { answerOwnerAsk, canEditRoom, joinedLines, joinedPhase, joinedRoomBase, joinedSelection, joinedSharedBots, reactInJoinedRoom, reactionNames, roomMentionPeople, roomMessage, roomPhotoBase, roomPictureUrl, setJoinedNotice, settleQuestion, workingLine, type JoinedEntry, type RoomLine, type RoomQuestion } from "@/lib/team-rooms";
import { shouldClearSelectedUnread, useStore, type Message } from "@/state/store";
import type { OwnerAsk } from "@/state/store-types";

import { AppErrorBanner } from "./AppErrorBanner";
import { ReconnectingCue } from "./ReconnectingCue";
import { RoomBotAvatar } from "./Avatar";
import { roomCallBot, useCallControls } from "./CallControls";
import { ChatScene, sceneOf } from "./ChatScene";
import { RoomPicture } from "./RoomPicture";
import { RoomTitle } from "./RoomTitle";
import { ShowPaneButton } from "./ShowPaneButton";
import { buildPeopleRoster, type MentionPeer, type PeopleRosterIdentity, type ShownRun } from "./WorkerRows";
import { TeamRoomComposer, TeamRoomStatus, useTeamRoomReply } from "./TeamRoomComposer";
import { useOwnerAsks, useRoomQuestions } from "./OwnerAsk";
import { PlayBar } from "./PlayBar";
import { TeamRoomTranscript } from "./TeamRoomRow";
import { TurnPresence, roomTurnDriver } from "./TurnPresence";

const NO_RUNS: ShownRun[] = [];
const NO_ASKS: OwnerAsk[] = [];
const NO_QUESTIONS: RoomQuestion[] = [];

export function JoinedRoomView({ roomId, hidden = false, onOpenTerminalPane }: { roomId: string; hidden?: boolean; onOpenTerminalPane?: (botId: string, sessionId: string) => void }) {
  const preview = useChatPreview();
  const { t, locale } = useI18n();
  const { state } = useStore();
  const sidebarOnRight = useSidebarSide() === "right";
  const [limit, setLimit] = useState(PAGE);
  const [exhausted, setExhausted] = useState<number>();
  const beforeOlder = useRef<(() => void) | null>(null);
  const failedOlder = useRef<(() => void) | null>(null);
  const paging = useRef<{ first: number; landed?: boolean; onFail?: () => void } | null>(null);
  const atEnd = useRef(true);
  const room = useJoinedRoom(roomId, limit, beforeOlder, failedOlder, atEnd);
  const entries = room?.entries;
  const hostBots = room?.state?.bots;
  const teamBots = room?.state?.teamBots;
  // Tags include every room bot; routing still enforces ownership.
  const bots = useMemo(() => (teamBots?.length ? [...(hostBots ?? []), ...teamBots] : hostBots), [hostBots, teamBots]);
  const myBots = room?.myBots;
  useEffect(() => noteChatShown(state.hydrated && !preview && entries ? roomId : undefined));
  const first = entries?.[0]?.seq;
  const count = entries?.length ?? 0;
  // A page that landed stays the one asked for until its rows are drawn, so a scroll in between cannot ask for it again.
  useLayoutEffect(() => {
    if (paging.current?.landed) paging.current = null;
  }, [entries]);
  const left = useRef<{ first: number; beforeCommit: () => void } | null>(null);
  const asking = useAskAgain(() => { if (left.current && left.current.first === first) loadOlder(left.current.beforeCommit); });
  const loadOlder = useCallback((beforeCommit: () => void, onFail?: () => void) => {
    if (first === undefined) return onFail?.();
    if (paging.current?.first === first) {
      if (onFail) paging.current.onFail = onFail;
      return;
    }
    const page: NonNullable<typeof paging.current> = paging.current = { first, onFail };
    const settled = asking();
    left.current = { first, beforeCommit };
    const finish = (loaded: boolean) => {
      if (paging.current !== page) return;
      beforeOlder.current = failedOlder.current = null;
      if (loaded) {
        page.landed = true;
        return beforeCommit();
      }
      paging.current = null;
      page.onFail?.();
    };
    void request(`${joinedRoomBase(roomId)}/older`, { method: "POST", body: JSON.stringify({ before: first }) })
      .then(({ more }) => {
        if (paging.current !== page) return;
        if (!more) {
          setExhausted(first);
          return finish(false);
        }
        beforeOlder.current = () => finish(true);
        failedOlder.current = () => finish(false);
        setLimit((shown) => Math.max(shown, count) + PAGE);
      })
      .catch(() => {
        finish(false);
        settled();
      });
  }, [roomId, first, count, asking]);
  const meId = room?.me.id;
  const meHost = room?.me.host;
  const people = room?.state?.people;
  const host = room?.state?.host;
  const hostSeats = room?.state?.hostSeats;
  // One line per entry for as long as the entry stays the same, so a new message draws one row.
  const lineOf = useMemo(() => {
    const made = new WeakMap<JoinedEntry, RoomLine>();
    return (entry: JoinedEntry) => {
      const line = made.get(entry) ?? joinedLines([entry], bots, meId, meHost, { host, people, hostSeats }, t, locale)[0]!;
      made.set(entry, line);
      return line;
    };
  }, [bots, meId, meHost, host, people, hostSeats, t, locale]);
  const lines = useMemo(() => (entries ?? []).map(lineOf), [entries, lineOf]);
  const names = useMemo(() => reactionNames(people ?? [], host, bots), [people, host, bots]);
  const notice = room?.state?.notice;
  const canReact = Boolean(room?.canReact);
  const noticeText = room?.noticeEntry?.text ?? notice?.text;
  const noticeControl = useMemo(() => ({
    entryId: notice?.entryId,
    text: noticeText,
    canUnpin: notice?.by === (meHost ? "host" : `person:${meId}`),
    set: canReact ? (entryId: string | null) => void setJoinedNotice(roomId, entryId).catch(() => {}) : undefined,
  }), [notice, noticeText, meHost, meId, canReact, roomId]);
  const onReact = useMemo(() => canReact ? (message: Message, emoji: string) => {
    const on = !message.reactions?.some(mark => mark.by === "user" && mark.emoji === emoji);
    void reactInJoinedRoom(roomId, message.roomEntryId ?? message.id, emoji, on).catch(() => {});
  } : undefined, [canReact, roomId]);
  const base = joinedRoomBase(roomId);
  const draftId = `joined:${roomId}`;
  const messages = useMemo(() => lines.map(roomMessage), [lines]);
  const { replyTo, selectReply, clearReply, consumeReply, restoreReply } = useTeamRoomReply(base, draftId, messages);
  const name = room?.state?.roomName ?? "";
  const phase = room ? joinedPhase(room) : room === null ? null : "connecting";
  const status =
    phase === null || room?.gone ? t("teamRoom.gone")
    : phase === "connecting" ? t("teamRoom.connecting")
    : phase === "offline" ? t("teamRoom.offline", { host: room?.state?.host ?? "" })
    : phase === "removed" ? t("teamRoom.removed")
    : phase === "left" ? t("teamRoom.left")
    : null;
  const me = room?.me.id;
  const composerPeople = room?.state ? roomMentionPeople(room.state.people.filter((person) => person.id !== me), room.state.host) : undefined;
  // an older host sends neither the switch nor Who answers
  const onlyAnswer = room?.state && me && !meHost ? (room.state.bots ?? []).filter((bot) => !hostBotWorks(room.state!, bot, me)).map((bot) => bot.id) : [];
  const readOnly = room?.state && onlyAnswer.length ? { host: room.state.host, rule: room.state.answers ?? { kind: "mentions" as const }, bots: onlyAnswer, canShare: Boolean(room.state.workers) } : undefined;
  const theyWork = onlyAnswer.length ? (room?.state?.bots ?? []).filter((bot) => !onlyAnswer.includes(bot.id)).map((bot) => bot.name) : [];
  const joined = phase === "connecting" || phase === "live" || phase === "offline";
  // a teammate's first look: what they can do here, until they say something
  const myWorks = room?.state?.people.find((person) => person.id === me)?.works;
  const firstLook = status === null && !meHost && myWorks !== undefined && !entries?.some((entry) => roomAuthorIsMine(entry.author, room?.me));
  const myTurns = (status === null ? myBots ?? [] : []).map((bot) => {
    const listed = teamBots?.find((candidate) => candidate.id === bot.id);
    const local = state.bots.find((candidate) => candidate.id === bot.botId);
    return { ...bot, local, driverKind: roomTurnDriver(local, state.instances) ?? listed?.model?.kind, name: listed?.name ?? "", color: (listed?.color || DEFAULT_MAUS_COLOR) as MausColor, mascotStyle: listed?.mascotStyle, portrait: listed?.portrait };
  });
  const starter = entries?.findLast((entry) => fromMember(entry.author));
  // an older host does not say who has something to stop
  const mine = meHost || (room?.askers ? room.askers.includes(me!) : room?.working?.some(work => work.asker === `person:${me}`) || (starter && roomAuthorIsMine(starter.author, room?.me)));
  const stoppable = myTurns.some((bot) => bot.working || bot.waiting) || (mine && Boolean(room?.working?.length || room?.waiting?.length || room?.botChain || room?.askers?.includes(me!)));
  const others = (status === null ? room?.working ?? [] : []).flatMap((work, at, all) => {
    const bot = all.findIndex((each) => each.id === work.id) === at ? bots?.find((candidate) => candidate.id === work.id) : undefined;
    const asker = work.asker === undefined ? undefined : roomByName(work.asker, { me: room?.me, host, people, hostSeats });
    return bot ? [{ ...work, driverKind: bot.model?.kind, name: bot.name, color: (bot.color || DEFAULT_MAUS_COLOR) as MausColor, mascotStyle: bot.mascotStyle, portrait: bot.portrait, label: workingLine(bot.name, asker, work.step) }] : [];
  });
  const chain = status === null ? room?.botChain : undefined;
  const jumpRef = useRef<((id: string | null) => void) | null>(null);
  const offline = useOfflineJobs(room);
  // Until the host confirms its status, work remembered from before stays unreachable in People as in Workers.
  const live = phase === "live" && (!offline?.length || Boolean(room && hasRoomPresence(room)));
  // An older host sends no list, and an offline one says nothing about who is here.
  const online = live && room?.online?.length ? room.online : undefined;
  const meName = room?.me.name;
  const removed = canEditRoom(room) ? room.state.removed : undefined;
  const readMembers = useCallback(() => ({
    bots: bots ?? [],
    people: people ?? [],
    host: host ?? "",
    hostSeats,
    removed,
    me: { id: meId ?? "", name: meName, host: meHost },
    here: new Set((myBots ?? []).map((bot) => bot.id)),
    working: [...(room?.working ?? []), ...(myBots ?? []).filter((bot) => bot.working)],
    online,
    live, needs: new Set(room?.waiting),
  }), [bots, people, host, hostSeats, removed, meId, meName, meHost, room?.working, myBots, online, live, room?.waiting]);
  const answers = room?.state?.answers;
  const away = useMemo(() => roomAway({ ...readMembers(), answers, heard: entries?.at(-1)?.at }, () => joinedActivity(base, entries ?? []).lines), [readMembers, answers, base, entries]);
  const helpers = useHelperReceipts(room?.helpers, room ? `${room.roomId}:${room.me.id}` : undefined);
  const panes = useMemo(() => Object.values(state.terminalThreads ?? {}).flat(), [state.terminalThreads]);
  const helperRows = useMemo(() => helpers?.length ? helperJobs({ helpers, bots: bots ?? [], people: people ?? [], host: host ?? "", me: { id: meId ?? "", host: meHost }, here: new Set((myBots ?? []).map((bot) => bot.id)), online, live }).map((job) => {
    const botId = myBots?.find((bot) => bot.id === job.botId)?.botId;
    const own = botId && job.state === "working" && panes.some((pane) => pane.botId === botId && pane.sessionId === job.sessionId);
    return own ? job : { ...job, sessionId: undefined };
  }) : undefined, [helpers, bots, people, host, meId, meHost, myBots, online, live, panes]);
  const openPane = useCallback((sessionId: string) => {
    const botId = panes.find((pane) => pane.botId && pane.sessionId === sessionId)?.botId;
    if (botId) onOpenTerminalPane?.(botId, sessionId);
  }, [panes, onOpenTerminalPane]);
  const questions = room?.questions ?? NO_QUESTIONS;
  const readJobs = useCallback((): GroupJobsInput => {
    const members = readMembers();
    const page = joinedActivity(base, entries ?? [], room?.hasMore);
    return {
      ...members,
      ...page,
      working: withOwnAsks(members.working, page.lines, questions.map(({ botId, askId }) => [botId, askId])),
      questions: questions.map(({ id, botId, at, text }) => ({ id, botId, at, card: { title: "", subtitle: text, askUser: true } })),
      name, plans: room?.plans,
      answers: room?.state?.answers,
      needs: new Set([...(room?.waiting ?? []), ...(myBots ?? []).filter(bot => bot.waiting).map(bot => bot.id), ...questions.map(({ botId }) => botId)]),
      answerable: new Set([...(meHost ? room?.waiting ?? [] : []), ...questions.map(({ botId }) => botId)]),
      offline,
      helpers,
      heard: entries?.at(-1)?.at,
    };
  }, [readMembers, questions, name, meHost, room?.plans, entries, room?.waiting, myBots, base, room?.hasMore, room?.state?.answers, offline, helpers]);
  const questionRef = useRef<((id: string) => void) | null>(null);
  const jobs = useMemo(() => ({ read: readJobs, onJump: (id: string) => (questions.some((question) => question.id === id) ? questionRef : jumpRef).current?.(id) }), [readJobs, questions]);
  const picture = roomPictureUrl(base, room?.state?.picture);
  const face = useMemo(() => picture ? { picture, retry: room?.link } : undefined, [picture, room?.link]);
  const leadId = room?.state?.answers?.kind === "member" ? room.state.answers.botId : undefined;
  const photoBase = roomPhotoBase(roomId);
  const hostPhoto = room?.state?.hostPhoto;
  const myPhoto = state.config?.profile?.avatarUrl;
  const ownerAsks = useOwnerAsks({
    asks: room?.ownerAsks ?? NO_ASKS, lessons: room?.lessons ?? NO_ASKS, group: name, shared: room ? joinedSharedBots(room) : undefined, picture, bots: bots ?? [], localBot: (id) => myBots?.find((bot) => bot.id === id)?.botId,
    canShare: !meHost || Boolean(room?.state?.workers),
    photo: (personId) => {
      const version = personId === "host" ? hostPhoto : people?.find((person) => person.id === personId)?.photo;
      return version ? `${photoBase}/${personId}?v=${version}` : undefined;
    },
    answer: (askId, answer) => answerOwnerAsk(base, askId, answer),
  });
  const asked = useRoomQuestions({ questions, bots: bots ?? [], entries: entries ?? [], answer: (id, reply) => settleQuestion(base, id, reply), onJump: (entryId) => jumpRef.current?.(entryId) });
  const pins = asked.length ? [...asked, ...ownerAsks.pins.filter((pin) => !pin.onSend)] : ownerAsks.pins;
  const rosterIdentity = useMemo<PeopleRosterIdentity>(() => ({
    working: readMembers().working, waitingIds: room?.waiting, photos: { base: photoBase, host: hostPhoto, mine: myPhoto },
    name, face, leadId, members: bots, people, host, hostSeats, removed, meId, meName, meHost, live, online, localBots: myBots, directory: state.bots, instances: state.instances, t,
  }), [readMembers, room?.waiting, photoBase, hostPhoto, myPhoto, name, face, leadId, bots, people, host, hostSeats, removed, meId, meName, meHost, live, online, myBots, state.bots, state.instances, t]);
  const readRoster = useCallback(() => buildPeopleRoster({ ...rosterIdentity, room: readMembers() }), [rosterIdentity, readMembers]);
  const mentionRef = useRef<((peer: MentionPeer) => void) | null>(null);
  const peopleTarget = useMemo(() => ({ kind: "joined" as const, roomId }), [roomId]);
  const onMention = useCallback((peer: MentionPeer) => { mentionRef.current?.(peer); }, []);
  const hasRoom = Boolean(room);
  const workers = useMemo(() => ({
    name, runs: NO_RUNS, jobs, helpers: helperRows, face, onOpenTerminalPane: openPane,
    readRoster: hasRoom ? readRoster : undefined,
    rosterIdentity: hasRoom ? rosterIdentity : undefined,
    peopleTarget: hasRoom ? peopleTarget : undefined,
    onMention: hasRoom && joined ? onMention : undefined,
  }), [name, jobs, helperRows, face, openPane, hasRoom, readRoster, rosterIdentity, peopleTarget, joined, onMention]);
  const skin = useSkin();
  const scene = sceneOf(skin);
  const sceneSend = useRef<(() => void) | null>(null);
  const [heldSlot, setHeldSlot] = useState<HTMLDivElement | null>(null);
  const seq = entries?.at(-1)?.seq;
  const call = useCallControls(status === null ? roomCallBot(state.bots) : undefined, hidden, { id: roomId, kind: "joined", name });
  useEffect(() => {
    if (preview) return;
    const read = () => {
      if (seq === undefined || !shouldClearSelectedUnread(state, { id: joinedSelection(roomId), unread: Boolean(room?.unread) }, document.visibilityState === "visible" && document.hasFocus())) return;
      void request(`${base}/read`, { method: "POST", body: JSON.stringify({ seq }) }).catch(() => {});
    };
    read();
    window.addEventListener("focus", read);
    document.addEventListener("visibilitychange", read);
    return () => {
      window.removeEventListener("focus", read);
      document.removeEventListener("visibilitychange", read);
    };
  }, [base, roomId, room?.unread, seq, state.selectedId, state.workspaceOpen, state.appSettingsOpen, state.pluginsOpen, preview]);
  const working = myTurns.some((bot) => bot.working) || others.length > 0 || Boolean(chain);
  return (
    <main data-team-room="joined" data-team-room-phase={phase ?? "gone"} data-scene={scene} className="relative flex h-full min-w-0 flex-1 flex-col bg-app">
      {scene && <ChatScene scene={scene} skin={skin} working={working} threadId={base} hidden={hidden} sendRef={sceneSend} />}
      <div className={cn("flex min-h-[3.25rem] items-center justify-between px-5 py-3", sidebarOnRight ? DRAWER_HEADER_RIGHT : DRAWER_HEADER_LEFT)}>
        <RoomTitle name={name} threadId={joinedSelection(roomId)} picture={<RoomPicture src={picture} retry={room?.link} />} guests={room?.state?.visitors} disabled={!room?.state} />
        {room && joined && (
          <div data-no-swipe className="flex shrink-0 items-center gap-1">
            <ShowPaneButton threadId={joinedSelection(roomId)} workers={workers} />
          </div>
        )}
      </div>
      {!preview && <PlayBar />}
      <AppErrorBanner />
      <ReconnectingCue />
      <TeamRoomTranscript
        key={base}
        paneId={joinedSelection(roomId)}
        ownerSeat={meHost}
        jumpRef={jumpRef}
        atEndRef={atEnd}
        working={working && !hidden}
        lines={lines}
        joins={room?.state?.joins}
        photoBase={photoBase}
        councils={room?.councils}
        loading={room === undefined}
        hasMore={Boolean(room?.hasMore && first !== exhausted)}
        loadOlder={loadOlder}
        mine={(line) => roomAuthorIsMine(line.author, room?.me)}
        base={base}
        label={t("chat.roomAria", { name })}
        people={room?.state?.people}
        hostName={room?.state?.host}
        onReply={selectReply}
        reactionNames={names}
        onReact={onReact}
        notice={noticeControl}
        empty={entries && room?.state ? { name, members: [room.state.host, ...room.state.people.map((person) => person.name)], picture: roomPictureUrl(base, room.state.picture), retry: room.link } : undefined}
        heldRef={setHeldSlot}
        presence={myTurns.map((bot) => (
          <TurnPresence
            key={bot.id}
            driverKind={bot.driverKind}
            avatar={<RoomBotAvatar bot={bot.local ?? { name: bot.name, color: bot.color, mascotStyle: bot.mascotStyle, portrait: bot.portrait }} state="thinking" size={36} forward={false} lookAround={1} trackPointer={false} />}
            visible={Boolean(bot.working)}
            label={t("teamRoom.botWorking", { name: bot.name })}
            since={workStart(bot)}
          />
        )).concat(others.map((bot) => (
          <TurnPresence
            key={bot.id}
            driverKind={bot.driverKind}
            avatar={<RoomBotAvatar bot={bot} state="thinking" size={36} forward={false} lookAround={1} trackPointer={false} />}
            visible
            label={bot.label}
            since={workStart(bot)}
          />
        )))}
      />
      {heldSlot && createPortal(room?.outbox?.filter((line) => line.failed).map((line) => (
        <div key={line.sendId} role="status" className="mb-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12.5px] break-words text-danger">
          {t("composer.notSent", { text: line.text || line.files?.map((file) => file.name).join(", ") || t("composer.attachment") })}
        </div>
      )), heldSlot)}
      <div className={cn("w-full shrink-0", CHAT_COLUMN_CLASS)}>
        {joined ? (
          <>
            {status !== null && <div role="status" className="mb-2 px-5 text-center text-[13px] text-ink-secondary">{status}</div>}
            {firstLook && <div data-room-can role="status" className="mb-2 px-5 text-center text-[13px] text-ink-secondary">{myWorks && theyWork.length
              ? t("teamRoom.joinedSomeWork", { names: new Intl.ListFormat(localeTag(locale), { type: "conjunction" }).format(theyWork) })
              : t(myWorks ? "teamRoom.joinedCanWork" : "teamRoom.joinedReadOnly", { host: host ?? "" })}</div>}
            <TeamRoomComposer
              key={roomId}
              name={name}
              guests={Boolean(room?.state?.visitors)}
              base={base}
              draftId={draftId}
              people={composerPeople}
              bots={bots}
              replyTo={replyTo}
              onClearReply={clearReply}
              onConsumeReply={consumeReply}
              onRestoreReply={restoreReply}
              offline={!room || room.gone}
              outbox={room?.outbox}
              status={myTurns.flatMap((bot) => bot.waiting ? [{ id: bot.id, text: t("teamRoom.botBusy", { name: bot.name }) }] : bot.error ? [{ id: bot.id, text: t("teamRoom.botFailed", { name: bot.name }), failed: true }] : [])}
              onStop={stoppable ? () => void request(`${base}/stop`, { method: "POST", body: JSON.stringify({ seq: entries?.at(-1)?.seq ?? 0 }) }).catch(() => {}) : undefined}
              onSend={() => { jumpRef.current?.(null); sceneSend.current?.(); }}
              chain={chain}
              readOnly={readOnly}
              call={call}
              mentionRef={mentionRef}
              questionRef={questionRef}
              away={away}
              ownerAsks={pins}
              heldSlot={heldSlot}
            />
            {skin === "multiplexer" && <div aria-hidden="true" className="term-status" data-term-window={name} />}
          </>
        ) : <TeamRoomStatus text={status ?? ""} />}
      </div>
      {ownerAsks.dialog}
    </main>
  );
}
