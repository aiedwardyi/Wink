// Room details' People: the code and Remove for the host on any of their PCs, the list for everyone.
import { useEffect, useId, useRef, useState } from "react";
import { UserPlus } from "lucide-react";

import { useI18n, type MessageKey } from "@/lib/i18n";
import { hostRoster, joinedRoster } from "@/lib/room-roster";
import { inviteErrorKey, inviteToRoom, isTeamRoom, letBackIn, removeFromRoom, removeJoinedPerson, removeMyBot, removeTeamBot, roomPeople, roomRemoved, setCanWork, setJoinedCanWork, shareErrorKey, shareGroup, turnOnPhoneAccess, type JoinedView, type RoomInviteCode } from "@/lib/team-rooms";
import { usePresence } from "@/lib/use-presence";
import { useStore, type Group } from "@/state/store";
import type { TeamBot } from "@/state/store-types";

import { InitialsAvatar, profileInitials, type RoomBotLook } from "./Avatar";
import { DETAILS_BOX, DETAILS_ROW, DetailsSwitch } from "./BotDetailsRows";
import { ConfirmDialog } from "./ConfirmDialog";
import { useRemoveBotConfirm } from "./RemoveBotConfirm";
import { RoomCode } from "./RoomCode";
import { RoomDetailsBots, type BotsDraft } from "./RoomDetailsBots";
import { RoomOwnName } from "./RoomOwnName";
import { useSwitchToAutoConfirm } from "./SwitchToAutoConfirm";
import { BotsToggle, RosterBots, StrayBots, useFolds, useHeldOrder } from "./RoomRoster";
import { BotRow, JoinedBots } from "./RoomTeamBots";

const CAN_WORK = "mt-2 flex items-center justify-between gap-3";

type Coded = RoomInviteCode | { problem: MessageKey };
/** a message key, or a failure already worded with the bots it names */
type Problem = MessageKey | { said: string };

/** `nested`: one roster, each person's bots under them, your Add bot on the panel's draft. */
export function HostPeople({ group, nested }: { group: Group; nested?: BotsDraft }) {
  const { t } = useI18n();
  const { state, dispatch } = useStore();
  const teamRoom = isTeamRoom(group);
  const shared = Boolean(group.hosted && group.room && "people" in group.room);
  const [code, setCode] = useState<RoomInviteCode | null>(null);
  const [busy, setBusy] = useState(shared);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [codeChanged, setCodeChanged] = useState(false);
  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null);
  const confirm = usePresence(removing);
  const [askingOn, setAskingOn] = useState(false);
  const turnOn = usePresence(askingOn);
  const alive = useRef(true);
  const sharedHere = useRef(false);
  const people = roomPeople(group);
  const removed = roomRemoved(group);
  const online = new Set(group.room && "online" in group.room ? group.room.online : []);
  const folds = useFolds();
  const foldId = useId();
  const roster = nested ? hostRoster(group) : null;
  const { rows, hold } = useHeldOrder(roster?.rows ?? []);
  const listed: Array<(typeof people)[number] & { bots: readonly TeamBot[] }> = roster ? rows.flatMap((row) => (row.kind === "person" ? [row] : [])) : people.map((person) => ({ ...person, bots: [] }));
  const removedRows: ReadonlyArray<{ id: string; name: string }> = roster ? rows.filter((row) => row.kind === "removed") : removed;
  const yours = rows.find((row) => row.kind === "you")?.bots ?? [];
  const yourFaces = nested ? [...state.bots.filter((bot) => group.memberIds.includes(bot.id)), ...yours] : [];
  const yourName = state.config?.profile?.name || t("teamRoom.host");
  const botRemove = useRemoveBotConfirm();
  const autoAsk = useSwitchToAutoConfirm(group.memberIds, (said) => setProblem({ said }));
  const removeBot = (bot: TeamBot) => botRemove.ask(bot.name, () => void (group.hosted && removeTeamBot(group.hosted.roomId, bot.id).catch(() => setProblem("errors.request"))));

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
      if (shared) void invite(false);
    }
    sharedHere.current = false;
    return () => {
      alive.current = false;
    };
  }, [group.id, shared]);

  const remove = async (gone: { id: string; name: string }) => {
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
    if (group.room && "people" in group.room) dispatch({ type: "groupPatched", group: { id: group.id, room: { ...group.room, people: group.room.people.filter((person) => person.id !== gone.id), removed: barred, ...(group.room.teamBots && { teamBots: group.room.teamBots.filter((bot) => bot.owner !== gone.id) }) } } });
    setCode(null);
    void invite(false);
  };

  const patchPeople = (id: string, works: boolean) => {
    if (group.room && "people" in group.room) dispatch({ type: "groupPatched", group: { id: group.id, room: { ...group.room, people: group.room.people.map((person) => (person.id === id ? { ...person, works } : person)) } } });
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
    if (group.room && "people" in group.room) dispatch({ type: "groupPatched", group: { id: group.id, room: { ...group.room, removed: removed.filter((person) => person.id !== personId) } } });
  };

  return (
    <>
      <ul className={DETAILS_BOX} aria-label={t("teamRoom.people")} {...hold}>
        <RoomOwnName
          name={state.config?.profile?.name ?? ""}
          fallback={t("teamRoom.host")}
          below={nested && <RoomDetailsBots group={group} draft={nested} nested={{ bots: yours, id: `${foldId}-you`, open: folds.isOpen("you"), toggle: yourFaces.length > 0 && <BotsToggle name={yourName} bots={yourFaces} open={folds.isOpen("you")} controls={`${foldId}-you`} onToggle={() => folds.flip("you")} /> }} />}
        />
        {listed.map((person) => (
          <PersonRow
            key={person.id}
            name={person.name}
            online={online.has(person.id)}
            below={
              <>
                {person.bots.length > 0 && (
                  <RosterBots id={`${foldId}-${person.id}`} open={folds.isOpen(person.id)} name={person.name} toggle={<BotsToggle name={person.name} bots={person.bots} open={folds.isOpen(person.id)} controls={`${foldId}-${person.id}`} onToggle={() => folds.flip(person.id)} />}>
                    {person.bots.map((bot) => <BotRow key={bot.id} bot={bot} label={bot.name} sub remove={removeBot(bot)} />)}
                  </RosterBots>
                )}
                <div className={CAN_WORK}>
                  <span className="min-w-0 text-[13px] text-ink-secondary">{t("teamRoom.canWork")}</span>
                  <DetailsSwitch on={Boolean(person.works)} label={t("teamRoom.canWorkNamed", { name: person.name })} onToggle={() => void toggleWorks(person)} />
                </div>
              </>
            }
          >
            <RemovePersonButton name={person.name} onClick={() => setRemoving({ id: person.id, name: person.name })} />
          </PersonRow>
        ))}
        {shared && people.length === 0 && <li className={`${DETAILS_ROW} text-[13px] text-ink-secondary`}>{t("teamRoom.nobody")}</li>}
        {removedRows.map((person) => (
          <PersonRow key={person.id} name={person.name} gone>
            <button
              type="button"
              onClick={() => void letBack(person.id)}
              aria-label={t("teamRoom.letBackNamed", { name: person.name })}
              className="shrink-0 rounded-md px-2 py-1 text-[12px] font-medium text-accent hover:bg-raised"
            >
              {t("teamRoom.letBack")}
            </button>
          </PersonRow>
        ))}
        {roster && roster.strays.length > 0 && <StrayBots>{roster.strays.map((bot) => <BotRow key={bot.id} bot={bot} label={bot.name} sub remove={removeBot(bot)} />)}</StrayBots>}
        {!code && !(shared && busy) && <InviteRow busy={busy} onInvite={() => void invite(true)} />}
      </ul>
      {code && <div className="mt-3"><RoomCode key={code.code} {...code} /></div>}
      {codeChanged && <p role="status" className="mt-1 px-3 text-[12.5px] text-ink-secondary">{t("teamRoom.codeChanged")}</p>}
      {problem && <p role="alert" className="mt-1 px-3 text-[12.5px] text-danger">{typeof problem === "string" ? t(problem) : problem.said}</p>}
      {problem === "teamRoom.phoneOff" && <button type="button" onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "companion" })} className="mt-1 px-3 text-[12.5px] font-medium text-accent hover:underline">{t("teamRoom.openPhoneAccess")}</button>}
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
      {confirm.mounted && confirm.value && (
        <ConfirmDialog
          closing={confirm.closing}
          title={t("teamRoom.removeTitle", { name: confirm.value.name })}
          body={t("teamRoom.removeBody")}
          confirmLabel={t("teamRoom.remove")}
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            setRemoving(null);
            void remove(confirm.value!);
          }}
        />
      )}
      {botRemove.dialog}
      {autoAsk.dialog}
    </>
  );
}

export function JoinedPeople({ room, nested }: { room: JoinedView; nested?: BotsDraft }) {
  const { t } = useI18n();
  const folds = useFolds();
  const foldId = useId();
  const people = room.state?.people ?? [];
  const [works, setWorks] = useState(() => new Set(room.works));
  const [problem, setProblem] = useState<Problem | null>(null);
  const autoAsk = useSwitchToAutoConfirm(room.myBots?.map((bot) => bot.botId) ?? [], (said) => setProblem({ said }));
  useEffect(() => setWorks(new Set(room.works)), [room.works]);
  // this PC is one of the host's: Invite and Remove ask the host PC
  const owner = room.status === "joined" && Boolean(room.me.host);
  const [code, setCode] = useState<RoomInviteCode | null>(null);
  const [inviting, setInviting] = useState(false);
  const [codeChanged, setCodeChanged] = useState(false);
  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null);
  const confirm = usePresence(removing);
  const botRemove = useRemoveBotConfirm();
  useEffect(() => {
    setCode(null);
    setCodeChanged(false);
  }, [room.roomId]);
  const invite = async () => {
    setInviting(true);
    setProblem(null);
    const result = await inviteToRoom(room.roomId, true);
    setInviting(false);
    if ("code" in result) setCode(result);
    else setProblem(inviteErrorKey(result.status));
  };
  const remove = async (gone: { id: string; name: string }) => {
    setProblem(null);
    try {
      await removeJoinedPerson(room.roomId, gone.id);
    } catch {
      return setProblem("errors.request");
    }
    setCode(null);
    setCodeChanged(true);
  };
  const removeButton = (person: { id: string; name: string }) => owner && <RemovePersonButton name={person.name} onClick={() => setRemoving({ id: person.id, name: person.name })} />;
  const removeBot = (bot: { id: string; name: string }) => (owner ? botRemove.ask(bot.name, () => void removeMyBot(room.roomId, bot.id).catch(() => setProblem("errors.request"))) : undefined);
  const inviteRow = owner && !code && <InviteRow busy={inviting} onInvite={() => void invite()} />;
  const ownerParts = (
    <>
      {code && <div className="mt-3"><RoomCode key={code.code} {...code} /></div>}
      {codeChanged && <p role="status" className="mt-1 px-3 text-[12.5px] text-ink-secondary">{t("teamRoom.codeChanged")}</p>}
      {confirm.mounted && confirm.value && (
        <ConfirmDialog
          closing={confirm.closing}
          title={t("teamRoom.removeTitle", { name: confirm.value.name })}
          confirmLabel={t("teamRoom.remove")}
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            setRemoving(null);
            void remove(confirm.value!);
          }}
        />
      )}
      {botRemove.dialog}
    </>
  );
  // only this PC's bots are switched, so the switch shows once one of them is in the room
  const mine = room.status === "joined" && Boolean(room.myBots?.length);
  const toggle = async (id: string) => {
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
  const roster = nested ? joinedRoster(room) : null;
  const { rows, hold } = useHeldOrder(roster?.rows ?? []);
  const foldToggle = (id: string, name: string, bots: ReadonlyArray<RoomBotLook & { id: string }>) => bots.length > 0 && <BotsToggle name={name} bots={bots} open={folds.isOpen(id)} controls={`${foldId}-${id}`} onToggle={() => folds.flip(id)} />;
  const canWork = (id: string, name: string) => mine && (
    <div className={CAN_WORK}>
      <span className="min-w-0 text-[13px] text-ink-secondary">{t("teamRoom.canWork")}</span>
      <DetailsSwitch on={works.has(id)} label={t("teamRoom.canWorkNamed", { name })} onToggle={() => void toggle(id)} />
    </div>
  );
  if (roster && nested) {
    return (
      <>
        <ul className={DETAILS_BOX} aria-label={t("teamRoom.people")} {...hold}>
          {rows.map((row) => {
            if (row.kind === "you") return <RoomOwnName key={row.id} name={row.name} below={<JoinedBots room={room} draft={nested} nested={{ bots: row.bots, id: `${foldId}-${row.id}`, open: folds.isOpen(row.id), toggle: foldToggle(row.id, row.name, row.bots) }} />} />;
            const host = row.kind === "host";
            const id = host ? "host" : row.id;
            const bots = host ? [...(room.state?.bots ?? []), ...row.bots] : row.bots;
            // this PC is one of the host's, so the host row is you
            const yours = host && Boolean(room.me.host);
            const list = yours ? <JoinedBots room={room} draft={nested} nested={{ bots, id: `${foldId}-${id}`, open: folds.isOpen(id), toggle: foldToggle(id, row.name, bots) }} /> : bots.length > 0 && (
              <RosterBots id={`${foldId}-${id}`} open={folds.isOpen(id)} name={row.name} toggle={foldToggle(id, row.name, bots)}>
                {bots.map((bot) => <BotRow key={bot.id} bot={bot} label={bot.name} sub remove={host ? undefined : removeBot(bot)} />)}
              </RosterBots>
            );
            return (
              <PersonRow key={id} name={row.name} online={host ? room.link === "live" : room.online?.includes(row.id)} tag={host && t("teamRoom.host")} below={<>{list}{canWork(id, row.name)}</>}>
                {!host && removeButton(row)}
              </PersonRow>
            );
          })}
          {roster.strays.length > 0 && <StrayBots>{roster.strays.map((bot) => <BotRow key={bot.id} bot={bot} label={bot.name} sub remove={removeBot(bot)} />)}</StrayBots>}
          {inviteRow}
        </ul>
        {ownerParts}
        {problem && <p role="alert" className="mt-1 px-3 text-[12.5px] text-danger">{typeof problem === "string" ? t(problem) : problem.said}</p>}
        {autoAsk.dialog}
      </>
    );
  }
  return (
    <>
      <ul className={DETAILS_BOX} aria-label={t("teamRoom.people")}>
        <PersonRow name={room.state?.host ?? ""} online={room.link === "live"} tag={t("teamRoom.host")} below={canWork("host", room.state?.host ?? "")} />
        {people.map((person) => person.id === room.me.id ? <RoomOwnName key={person.id} name={person.name} /> : <PersonRow key={person.id} name={person.name} online={room.online?.includes(person.id)} below={canWork(person.id, person.name)}>{removeButton(person)}</PersonRow>)}
        {inviteRow}
      </ul>
      {ownerParts}
      {problem && <p role="alert" className="mt-1 px-3 text-[12.5px] text-danger">{typeof problem === "string" ? t(problem) : problem.said}</p>}
      {autoAsk.dialog}
    </>
  );
}

function InviteRow({ busy, onInvite }: { busy: boolean; onInvite: () => void }) {
  const { t } = useI18n();
  return (
    <li className={DETAILS_ROW}>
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
    </li>
  );
}

function RemovePersonButton({ name, onClick }: { name: string; onClick: () => void }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={t("teamRoom.removeNamed", { name })}
      className="-mr-2 shrink-0 rounded-md px-2 py-1 text-[12px] text-ink-secondary hover:bg-danger/10 hover:text-danger"
    >
      {t("teamRoom.remove")}
    </button>
  );
}

/** `tag` sits beside the name, like You on your own row, so actions keep the one right edge. */
function PersonRow({ name, gone = false, online = false, tag, below, children }: { name: string; gone?: boolean; online?: boolean; tag?: React.ReactNode; below?: React.ReactNode; children?: React.ReactNode }) {
  const { t } = useI18n();
  const row = (
    <>
      <span data-room-online={online || undefined} className="relative shrink-0">
        <InitialsAvatar initials={profileInitials({ name })} size={24} tone="bg-control" />
        {online && <span role="img" aria-label={t("team.online")} className="absolute -bottom-px -right-px size-2 rounded-full bg-success shadow-[0_0_0_2px_var(--color-card)]" />}
      </span>
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span className={`min-w-0 truncate text-[14px] ${gone ? "text-ink-secondary" : "text-ink"}`}>{name}</span>
        {tag && <span className="shrink-0 text-[12px] text-ink-secondary">{tag}</span>}
      </span>
      {children}
    </>
  );
  if (!below) return <li data-room-removed={gone || undefined} className={`${DETAILS_ROW} flex items-center gap-2.5 py-2`}>{row}</li>;
  return (
    <li className={`${DETAILS_ROW} py-2`}>
      <div className="flex items-center gap-2.5">{row}</div>
      {below}
    </li>
  );
}
