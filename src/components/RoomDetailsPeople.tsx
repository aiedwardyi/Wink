// Shared room invite code + people management actions, reused by Group details (join code) and the side pane People tab.
import { useEffect, useRef, useState } from "react";
import { UserPlus } from "lucide-react";

import { CARD_BUTTON } from "@/lib/button-style";
import { cn } from "@/lib/cn";
import { useI18n, type MessageKey } from "@/lib/i18n";
import { canEditRoom, endCanWork, hostRoomBase, inviteErrorKey, inviteToRoom, isTeamRoom, joinedRoomBase, letBackIn, ownerAction, ownerProblem, removeFromRoom, removeJoinedPerson, removeMyBot, removeTeamBot, roomHostSeats, roomPeople, roomRemoved, roomSharedBots, roomTeamBots, setGuestLinks, shareErrorKey, shareGroup, shareHostBot, shareMyBot, turnOnPhoneAccess, type JoinedView, type RoomInviteCode } from "@/lib/team-rooms";
import { usePresence } from "@/lib/use-presence";
import { useStore, useStoreDispatch, type Group } from "@/state/store";

import { DETAILS_BOX, DETAILS_ROW } from "./BotDetailsRows";
import { ConfirmDialog } from "./ConfirmDialog";
import { useRemoveBotConfirm } from "./RemoveBotConfirm";
import { RoomCode } from "./RoomCode";
import { useShareBot, type RoomProblemMessage } from "./ShareBot";

type Coded = RoomInviteCode | { problem: MessageKey };

const codeListeners = new Map<string, Set<(changed: boolean) => void>>();

function subscribeRoomCode(roomId: string | undefined, onRefresh: (changed: boolean) => void) {
  if (!roomId) return undefined;
  let set = codeListeners.get(roomId);
  if (!set) codeListeners.set(roomId, set = new Set());
  set.add(onRefresh);
  return () => {
    set?.delete(onRefresh);
    if (set?.size === 0 && codeListeners.get(roomId) === set) codeListeners.delete(roomId);
  };
}

function notifyRoomCodeChanged(roomId: string, changed: boolean) {
  codeListeners.get(roomId)?.forEach((fn) => fn(changed));
}

function InviteRow({ busy, compact, onInvite }: { busy: boolean; compact?: boolean; onInvite: () => void }) {
  const { t } = useI18n();
  if (compact) {
    return (
      <button
        type="button"
        data-group-invite
        onClick={onInvite}
        disabled={busy}
        className={cn(CARD_BUTTON, "member-action bg-accent/15 text-accent-text hover:bg-accent/20 disabled:opacity-40")}
      >
        <UserPlus size={15} aria-hidden className="shrink-0" />
        <span>{t("teamRoom.invite")}</span>
      </button>
    );
  }
  return (
    <div className={DETAILS_BOX}>
      <div className={DETAILS_ROW}>
        <button
          type="button"
          data-group-invite
          onClick={onInvite}
          disabled={busy}
          className="flex w-full items-center gap-2.5 text-left text-[14px] font-medium text-accent hover:brightness-110 disabled:opacity-40"
        >
          <UserPlus size={18} />
          {t("teamRoom.invite")}
        </button>
      </div>
    </div>
  );
}

/** Host join code / Invite action. `autoFetch`: Group details fetches an already-shared group's code on open; People tab keeps a compact Invite row until clicked. */
export function HostInviteCode({ group, autoFetch = true, compact = false }: { group: Group; autoFetch?: boolean; compact?: boolean }) {
  const { t } = useI18n();
  const { state, dispatch } = useStore();
  const teamRoom = isTeamRoom(group);
  const sharedBots = [...state.bots.filter((bot) => group.memberIds.includes(bot.id)), ...roomTeamBots(group)].filter((bot) => roomSharedBots(group).includes(bot.id));
  const shared = Boolean(group.hosted && group.room && "people" in group.room);
  const [code, setCode] = useState<RoomInviteCode | null>(null);
  const [busy, setBusy] = useState(autoFetch && shared);
  const [problem, setProblem] = useState<MessageKey | null>(null);
  const [codeChanged, setCodeChanged] = useState(false);
  const [askingOn, setAskingOn] = useState(false);
  const turnOn = usePresence(askingOn);
  const alive = useRef(true);
  const sharedHere = useRef(false);

  const fetchCode = async (): Promise<Coded> => {
    if (teamRoom) {
      const result = await inviteToRoom(group.hosted.roomId);
      return "code" in result ? result : { problem: inviteErrorKey(result.status) };
    }
    const result = await shareGroup(group.id);
    if (!("code" in result)) return { problem: shareErrorKey(result) };
    sharedHere.current = !shared;
    dispatch({ type: "groupPatched", group: result.group });
    return { code: result.code, short: result.short };
  };

  // With this PC's Devices switch off it asks only after a tap on Invite, never on open.
  const invite = async (tapped: boolean, turnedOn = false) => {
    setBusy(true);
    setProblem(null);
    const result = await fetchCode();
    if (!alive.current) return;
    setBusy(false);
    if (tapped && !turnedOn && "problem" in result && result.problem === "teamRoom.phoneOff") return setAskingOn(true);
    if ("problem" in result) return void (tapped && setProblem(result.problem));
    setCode({ code: result.code, short: result.short });
  };

  const turnOnAndInvite = async () => {
    setAskingOn(false);
    setBusy(true);
    const on = await turnOnPhoneAccess();
    if (!alive.current) return;
    if (on) return invite(true, true);
    setBusy(false);
    setProblem("teamRoom.phoneOff");
  };

  useEffect(() => {
    alive.current = true;
    // the tap that shared this group already holds its code
    if (!sharedHere.current) {
      setCode(null);
      if (autoFetch && shared) void invite(false);
      else setBusy(false);
    }
    sharedHere.current = false;
    return () => {
      alive.current = false;
    };
  }, [group.id, shared, autoFetch]);

  useEffect(() => subscribeRoomCode(group.hosted?.roomId, (changed) => {
    if (changed) setCodeChanged(true);
    setCode(null);
    if (autoFetch) void invite(false);
  }), [group.hosted?.roomId, autoFetch]);

  return (
    <>
      {!code && !(autoFetch && shared && busy) && <InviteRow busy={busy} compact={compact} onInvite={() => void invite(true)} />}
      {code && <div className={cn(compact ? "px-3 py-2" : "mt-3")}><RoomCode key={code.code} {...code} shared={sharedBots.map((bot) => bot.name)} /></div>}
      {codeChanged && <p role="status" className="mt-1 px-3 text-[12.5px] text-ink-secondary">{t("teamRoom.codeChanged")}</p>}
      {problem && <p role="alert" className="mt-1 px-3 text-[12.5px] text-danger">{t(problem)}</p>}
      {problem === "teamRoom.phoneOff" && (
        <button type="button" onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "companion" })} className="mt-1 px-3 text-[12.5px] font-medium text-accent hover:underline">
          {t("teamRoom.openPhoneAccess")}
        </button>
      )}
      {turnOn.mounted && (
        <ConfirmDialog
          closing={turnOn.closing}
          title={t("teamRoom.turnOnTitle")}
          body={t("teamRoom.turnOnBody")}
          confirmLabel={t("teamRoom.turnOnInvite")}
          danger={false}
          onCancel={() => setAskingOn(false)}
          onConfirm={() => void turnOnAndInvite()}
        />
      )}
    </>
  );
}

/** Owner-on-another-PC Invite / join code action for joined rooms. */
export function JoinedInviteCode({ room, compact = false }: { room: JoinedView; compact?: boolean }) {
  const { t } = useI18n();
  const owner = room.status === "joined" && Boolean(room.me.host);
  const sharedBots = [...(room.state?.bots ?? []), ...(room.state?.teamBots ?? [])].filter((bot) => bot.shared);
  const [code, setCode] = useState<RoomInviteCode | null>(null);
  const [inviting, setInviting] = useState(false);
  const [problem, setProblem] = useState<MessageKey | null>(null);
  const [codeChanged, setCodeChanged] = useState(false);

  useEffect(() => {
    setCode(null);
    setCodeChanged(false);
    setProblem(null);
  }, [room.roomId]);

  useEffect(() => subscribeRoomCode(room.roomId, (changed) => {
    setCode(null);
    if (changed) setCodeChanged(true);
  }), [room.roomId]);

  if (!owner) return null;
  const invite = async () => {
    setInviting(true);
    setProblem(null);
    const result = await inviteToRoom(room.roomId, true);
    setInviting(false);
    if ("code" in result) setCode(result);
    else setProblem(inviteErrorKey(result.status));
  };

  return (
    <>
      {!code && <InviteRow busy={inviting} compact={compact} onInvite={() => void invite()} />}
      {code && <div className={cn(compact ? "px-3 py-2" : "mt-3")}><RoomCode key={code.code} {...code} shared={sharedBots.map((bot) => bot.name)} /></div>}
      {codeChanged && <p role="status" className="mt-1 px-3 text-[12.5px] text-ink-secondary">{t("teamRoom.codeChanged")}</p>}
      {problem && <p role="alert" className="mt-1 px-3 text-[12.5px] text-danger">{t(problem)}</p>}
    </>
  );
}

/** Host PC people & bot management state (remove person/bot, let back in, share one of my bots), used by the People tab. */
export function useHostPeopleManage(group: Group) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const [problem, setProblem] = useState<RoomProblemMessage | null>(null);
  const [codeChanged, setCodeChanged] = useState(false);
  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null);
  const confirm = usePresence(removing);
  const alive = useRef(true);
  const removed = roomRemoved(group);
  const botRemove = useRemoveBotConfirm();
  const share = useShareBot({
    group: group.name,
    send: (botId, on) => shareHostBot(group.hosted!.roomId, botId, on),
    localBot: (botId) => botId,
    onProblem: setProblem,
  });

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, [group.id]);

  const removePersonNow = async (gone: { id: string; name: string }) => {
    if (!group.hosted) return;
    let result: Awaited<ReturnType<typeof removeFromRoom>>;
    try {
      result = await removeFromRoom(group.hosted.roomId, gone.id);
    } catch {
      return setProblem("errors.request");
    }
    if (!alive.current) return;
    if (result.codeChanged) setCodeChanged(true);
    // Only a PC the server barred is listed under Let back in.
    const barred = [...removed.filter((person) => person.id !== gone.id), ...(result.barred ? [gone] : [])];
    if (group.room && "people" in group.room) {
      dispatch({
        type: "groupPatched",
        group: {
          id: group.id,
          room: {
            ...group.room,
            people: group.room.people.filter((person) => person.id !== gone.id),
            removed: barred,
            ...(group.room.teamBots && { teamBots: group.room.teamBots.filter((bot) => bot.owner !== gone.id) }),
          },
        },
      });
    }
    notifyRoomCodeChanged(group.hosted.roomId, Boolean(result.codeChanged));
  };

  const letBack = async (personId: string) => {
    if (!group.hosted) return;
    try {
      await letBackIn(group.hosted.roomId, personId);
    } catch {
      return setProblem("errors.request");
    }
    if (group.room && "people" in group.room) {
      dispatch({ type: "groupPatched", group: { id: group.id, room: { ...group.room, removed: removed.filter((person) => person.id !== personId) } } });
    }
  };

  const removeLocalBot = (bot: { id: string; name: string }) =>
    botRemove.ask(bot.name, () => dispatch({ type: "removeGroupBot", groupId: group.id, botId: bot.id }));

  const removeRemoteBot = (bot: { id: string; name: string }) =>
    botRemove.ask(bot.name, () => void (group.hosted && removeTeamBot(group.hosted.roomId, bot.id).catch(() => setProblem("errors.request"))));

  const askRemovePerson = (person: { id: string; name: string }) => setRemoving(person);

  const endWorks = (personId: string) =>
    group.hosted && roomPeople(group).some((person) => person.id === personId && person.works === true)
      ? () => void endCanWork(hostRoomBase(group.hosted!.roomId), personId).catch(() => setProblem("errors.request"))
      : undefined;

  const guestLinks = (personId: string) => {
    const person = roomPeople(group).find((each) => each.id === personId);
    if (!group.hosted || !person) return;
    const { roomId } = group.hosted;
    return {
      on: Boolean(person.guestLinks),
      onToggle: () => {
        setProblem(null);
        void setGuestLinks(roomId, personId, !person.guestLinks).catch(() => setProblem("errors.request"));
      },
    };
  };

  const isShared = (bot: { id: string }) => roomSharedBots(group).includes(bot.id);

  // mine: the group's own bots, and one I brought from another of my PCs
  const shareableBot = (bot: { id: string; name: string; owner: string }) =>
    group.hosted && (group.memberIds.includes(bot.id) || roomHostSeats(group)?.includes(bot.owner))
      ? share.shareSwitch(bot, isShared(bot))
      : undefined;

  const dialogs = (
    <>
      {confirm.mounted && confirm.value && (
        <ConfirmDialog
          closing={confirm.closing}
          title={t("teamRoom.removeTitle", { name: confirm.value.name })}
          body={t("teamRoom.removeBody")}
          confirmLabel={t("teamRoom.remove")}
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            setRemoving(null);
            void removePersonNow(confirm.value!);
          }}
        />
      )}
      {botRemove.dialog}
      {share.dialog}
    </>
  );

  return {
    problem,
    codeChanged,
    isShared,
    shareableBot,
    endWorks,
    guestLinks,
    letBack,
    askRemovePerson,
    removeLocalBot,
    removeRemoteBot,
    dialogs,
  };
}

/** Joined PC people & bot management state (remove person/bot, share one of my bots), used by the People tab. */
export function useJoinedPeopleManage(room: JoinedView) {
  const { t } = useI18n();
  const [problem, setProblem] = useState<RoomProblemMessage | null>(null);
  const [codeChanged, setCodeChanged] = useState(false);
  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null);
  const confirm = usePresence(removing);
  const botRemove = useRemoveBotConfirm();
  const share = useShareBot({
    group: room.state?.roomName ?? "",
    send: (botId, on) => shareMyBot(room.roomId, botId, on),
    localBot: (id) => room.myBots?.find((bot) => bot.id === id)?.botId,
    onProblem: setProblem,
  });

  useEffect(() => { setCodeChanged(false); setProblem(null); }, [room.roomId]);

  const owner = room.status === "joined" && Boolean(room.me.host);
  const myBots = room.myBots ?? [];
  const edit = (change: Parameters<typeof ownerAction>[1]) => {
    setProblem(null);
    void ownerAction(room.roomId, change).catch((cause) => setProblem(ownerProblem(cause)));
  };
  const guestLinks = (personId: string) => {
    const person = room.state?.people.find((each) => each.id === personId);
    if (!person) return;
    const on = Boolean(person.guestLinks);
    return { on, onToggle: () => edit({ guestLinks: { personId, on: !on } }) };
  };

  const removePersonNow = async (gone: { id: string; name: string }) => {
    setProblem(null);
    try {
      await removeJoinedPerson(room.roomId, gone.id);
    } catch {
      return setProblem("errors.request");
    }
    setCodeChanged(true);
    notifyRoomCodeChanged(room.roomId, true);
  };

  // only this PC's bots are meant, so the row shows while one of them is in the room
  const endWorks = (personId: string) =>
    room.status === "joined" && myBots.length && room.works?.includes(personId)
      ? () => void endCanWork(joinedRoomBase(room.roomId), personId).catch(() => setProblem("errors.request"))
      : undefined;

  const isShared = (bot: { id: string }) =>
    Boolean([...(room.state?.bots ?? []), ...(room.state?.teamBots ?? [])].find((each) => each.id === bot.id)?.shared);

  // an older host names no workers and can't share a bot; this PC still decides about its own
  const shareableBot = (bot: { id: string; name: string }) => {
    if (room.status !== "joined" || !room.state || (owner && !room.state.workers)) return undefined;
    const hosted = room.state.bots?.find((each) => each.id === bot.id);
    const team = room.state.teamBots?.find((each) => each.id === bot.id);
    return myBots.some((own) => own.id === bot.id) || (owner && (hosted || (team && room.state.hostSeats?.includes(team.owner))))
      ? share.shareSwitch(bot, isShared(bot))
      : undefined;
  };

  const removableBot = (bot: { id: string; name: string }) =>
    myBots.some((own) => own.id === bot.id) || (owner && (
      room.state?.teamBots?.some((each) => each.id === bot.id) || room.state?.bots?.some((each) => each.id === bot.id)
    ))
      ? botRemove.ask(bot.name, () => void removeMyBot(room.roomId, bot.id).catch(() => setProblem("errors.request")))
      : undefined;

  const dialogs = (
    <>
      {confirm.mounted && confirm.value && (
        <ConfirmDialog
          closing={confirm.closing}
          title={t("teamRoom.removeTitle", { name: confirm.value.name })}
          confirmLabel={t("teamRoom.remove")}
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            setRemoving(null);
            void removePersonNow(confirm.value!);
          }}
        />
      )}
      {botRemove.dialog}
      {share.dialog}
    </>
  );

  return {
    owner,
    problem,
    codeChanged,
    isShared,
    shareableBot,
    endWorks,
    guestLinks: canEditRoom(room) ? guestLinks : undefined,
    onLetBackIn: canEditRoom(room) ? (person: { id: string }) => edit({ letBack: person.id }) : undefined,
    askRemovePerson: owner ? (person: { id: string; name: string }) => setRemoving(person) : undefined,
    removableBot,
    dialogs,
  };
}
