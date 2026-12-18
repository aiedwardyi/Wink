// Shared room invite code + people management actions, reused by Group details (join code) and the side pane People tab.
import { useEffect, useRef, useState } from "react";
import { UserPlus } from "lucide-react";

import { cn } from "@/lib/cn";
import { useI18n, type MessageKey } from "@/lib/i18n";
import { inviteErrorKey, inviteToRoom, isTeamRoom, letBackIn, removeFromRoom, removeJoinedPerson, removeMyBot, removeTeamBot, roomPeople, roomRemoved, setCanWork, setJoinedCanWork, shareErrorKey, shareGroup, turnOnPhoneAccess, type JoinedView, type RoomInviteCode } from "@/lib/team-rooms";
import { usePresence } from "@/lib/use-presence";
import { useStoreDispatch, type Group } from "@/state/store";

import { DETAILS_BOX, DETAILS_ROW } from "./BotDetailsRows";
import { ConfirmDialog } from "./ConfirmDialog";
import { useRemoveBotConfirm } from "./RemoveBotConfirm";
import { RoomCode } from "./RoomCode";
import { useSwitchToAutoConfirm } from "./SwitchToAutoConfirm";

type Coded = RoomInviteCode | { problem: MessageKey };
/** a message key, or a failure already worded with the bots it names */
export type RoomProblemMessage = MessageKey | { said: string };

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
        className="flex min-h-[36px] w-full items-center gap-2 px-3 py-1 text-left text-[13.5px] font-medium text-accent-text hover:bg-raised/50 disabled:opacity-40"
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
  const dispatch = useStoreDispatch();
  const teamRoom = isTeamRoom(group);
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
      {code && <div className={cn(compact ? "px-3 py-2" : "mt-3")}><RoomCode key={code.code} {...code} /></div>}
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
      {code && <div className={cn(compact ? "px-3 py-2" : "mt-3")}><RoomCode key={code.code} {...code} /></div>}
      {codeChanged && <p role="status" className="mt-1 px-3 text-[12.5px] text-ink-secondary">{t("teamRoom.codeChanged")}</p>}
      {problem && <p role="alert" className="mt-1 px-3 text-[12.5px] text-danger">{t(problem)}</p>}
    </>
  );
}

/** Host PC people & bot management state (remove person/bot, let back in, Can make bots work + Auto prompt), used by the People tab. */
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
  const autoAsk = useSwitchToAutoConfirm(group.memberIds, (said) => setProblem({ said }));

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

  const patchPeople = (id: string, works: boolean) => {
    if (group.room && "people" in group.room) {
      dispatch({
        type: "groupPatched",
        group: { id: group.id, room: { ...group.room, people: group.room.people.map((person) => (person.id === id ? { ...person, works } : person)) } },
      });
    }
  };

  const toggleWorks = async (person: { id: string; works?: boolean }) => {
    if (!group.hosted) return;
    const on = !person.works;
    patchPeople(person.id, on);
    const offer = autoAsk.flipped(person.id);
    // a flip clears the line naming bots left on Ask, as in joined groups; other problems stay
    setProblem((current) => (typeof current === "object" ? null : current));
    try {
      await setCanWork(group.hosted.roomId, person.id, on);
    } catch {
      patchPeople(person.id, !on);
      return setProblem("errors.request");
    }
    if (on) offer();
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
    botRemove.ask(bot.name, () => {
      const next = group.memberIds.filter((member) => member !== bot.id);
      dispatch({ type: "patchGroup", groupId: group.id, patch: { memberIds: next } });
    });

  const removeRemoteBot = (bot: { id: string; name: string }) =>
    botRemove.ask(bot.name, () => void (group.hosted && removeTeamBot(group.hosted.roomId, bot.id).catch(() => setProblem("errors.request"))));

  const askRemovePerson = (person: { id: string; name: string }) => setRemoving(person);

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
      {autoAsk.dialog}
    </>
  );

  return {
    people: roomPeople(group),
    removed,
    problem,
    codeChanged,
    toggleWorks,
    letBack,
    askRemovePerson,
    removeLocalBot,
    removeRemoteBot,
    dialogs,
  };
}

/** Joined PC people & bot management state (remove person/bot, Can make bots work + Auto prompt), used by the People tab. */
export function useJoinedPeopleManage(room: JoinedView) {
  const { t } = useI18n();
  const [works, setWorks] = useState(() => new Set(room.works));
  const [problem, setProblem] = useState<RoomProblemMessage | null>(null);
  const [codeChanged, setCodeChanged] = useState(false);
  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null);
  const confirm = usePresence(removing);
  const botRemove = useRemoveBotConfirm();
  const autoAsk = useSwitchToAutoConfirm(room.myBots?.map((bot) => bot.botId) ?? [], (said) => setProblem({ said }));

  useEffect(() => setWorks(new Set(room.works)), [room.works]);
  useEffect(() => { setCodeChanged(false); setProblem(null); }, [room.roomId]);

  const owner = room.status === "joined" && Boolean(room.me.host);
  // only this PC's bots are switched, so the switch shows once one of them is in the room
  const mine = room.status === "joined" && Boolean(room.myBots?.length);
  const myBots = room.myBots ?? [];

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

  const toggleWorks = async (id: string) => {
    const on = !works.has(id);
    const flip = (value: boolean) => setWorks((current) => {
      const next = new Set(current);
      if (value) next.add(id);
      else next.delete(id);
      return next;
    });
    flip(on);
    const offer = autoAsk.flipped(id);
    setProblem(null);
    try {
      await setJoinedCanWork(room.roomId, id, on);
    } catch {
      flip(!on);
      return setProblem("errors.request");
    }
    if (on) offer();
  };

  const removableBot = (bot: { id: string; name: string }) =>
    myBots.some((own) => own.id === bot.id) || (owner && room.state?.teamBots?.some((each) => each.id === bot.id))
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
      {autoAsk.dialog}
    </>
  );

  return {
    owner,
    mine,
    works,
    problem,
    codeChanged,
    toggleWorks,
    askRemovePerson: owner ? (person: { id: string; name: string }) => setRemoving(person) : undefined,
    removableBot,
    dialogs,
  };
}
