// The link a guest reads along with in a browser, for Members and Group details alike.
import { useEffect, useRef, useState } from "react";
import { ChevronDown, Eye } from "lucide-react";

import { PRIMARY_BUTTON } from "@/lib/button-style";
import { cn } from "@/lib/cn";
import { useSavedField } from "@/lib/saved-field";
import { endGuestLink, makeGuestLink, readGuestLink, removeGuest, type GuestLinkAnswer } from "@/lib/guest-link";
import { useI18n, type MessageKey } from "@/lib/i18n";
import { turnOnPhoneAccess, type JoinedView } from "@/lib/team-rooms";
import { usePresence } from "@/lib/use-presence";
import { useStoreDispatch, type Group } from "@/state/store";
import { GUEST_SITE, LINK_NAME_MAX, linkName } from "../../shared/link-name";
import type { VisitorLinkView, VisitorsHere } from "../../shared/visitors";

import { PersonFace } from "./Avatar";
import { DETAILS_BOX, DETAILS_ROW } from "./BotDetailsRows";
import { ConfirmDialog } from "./ConfirmDialog";
import { Fold } from "./Fold";
import { RoomCode } from "./RoomCode";

const HINT = "text-[12.5px] leading-relaxed text-ink-secondary";
const CREATE = cn(PRIMARY_BUTTON, "rounded-lg px-3 py-1.5 text-[13px] font-semibold disabled:opacity-40 pointer-coarse:min-h-11 pointer-coarse:px-4");

type LinkGroup = Group | { id: string; joined: string; owner: boolean; visitors?: VisitorsHere };

const ownsGroup = (room: JoinedView) => Boolean(room.state?.me?.guestLinks);

/** The link as it will be. Leaving the field turns what was typed into the name it gets. */
function LinkName({ name, onName }: { name: string; onName: (name: string) => void }) {
  const { t } = useI18n();
  return (
    <div className="w-full">
      <label data-guest-link-name className="flex items-center rounded-lg bg-inset px-3 py-2 font-mono text-[12.5px] text-ink-secondary">
        <span className="shrink-0">{GUEST_SITE.slice("https://".length)}/</span>
        <input
          value={name}
          onChange={(event) => onName(event.target.value)}
          onBlur={() => onName(linkName(name))}
          maxLength={LINK_NAME_MAX}
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          aria-label={t("guestLink.name")}
          style={{ width: `${Math.max(name.length, 3) + 1}ch` }}
          className="min-w-0 border-b border-hairline bg-transparent text-ink focus:border-accent focus:outline-none max-md:text-[16px]"
        />
        <span aria-hidden className="shrink-0">#••••••••</span>
      </label>
      <p className={cn(HINT, "mt-1.5 px-3")}>{t("guestLink.nameHint")}</p>
    </div>
  );
}

export const canManageGuestLink = (room: JoinedView) =>
  room.status === "joined" && (ownsGroup(room) || room.state?.people.some((person) => person.id === room.me.id && person.guestLinks));

export function JoinedGuestLink({ room, compact }: { room: JoinedView; compact?: boolean }) {
  if (!canManageGuestLink(room)) return null;
  const group = { id: room.roomId, joined: room.roomId, owner: ownsGroup(room), visitors: room.state?.visitors };
  return compact ? <GuestLinkRow key={group.id} group={group} /> : <div className="mt-4"><HostGuestLink group={group} /></div>;
}

/** `compact`: the Members pane keeps it to one row until it is opened or a link is on. */
export function HostGuestLink({ group, compact = false }: { group: LinkGroup; compact?: boolean }) {
  const { t } = useI18n();
  if (compact) return <GuestLinkRow key={group.id} group={group} />;
  return (
    <div className={DETAILS_BOX}>
      <div className={DETAILS_ROW}>
        <div className="text-[14px] font-medium text-ink">{t("guestLink.title")}</div>
        <p className={HINT}>{t("guestLink.what")}</p>
        <GuestLink key={group.id} group={group} />
      </div>
    </div>
  );
}

function GuestLinkRow({ group }: { group: LinkGroup }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(Boolean(group.visitors));
  return (
    <>
      <button
        type="button"
        data-guest-link-row
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex min-h-[36px] w-full items-center gap-2 px-3 py-1 text-left hover:bg-raised/50"
      >
        <Eye size={15} aria-hidden className="shrink-0 text-accent-text" />
        <span className="min-w-0 flex-1">
          <span className="block text-[13.5px] font-medium text-accent-text">{t("guestLink.title")}</span>
          <span className="block text-[12px] text-ink-secondary">{t("guestLink.what")}</span>
        </span>
        <ChevronDown size={15} aria-hidden className={cn("shrink-0 text-ink-secondary transition-transform motion-reduce:transition-none", open && "rotate-180")} />
      </button>
      <Fold open={open}><div className="px-3 pb-2"><GuestLink group={group} /></div></Fold>
    </>
  );
}

function GuestLink({ group }: { group: LinkGroup }) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const [link, setLink] = useState<VisitorLinkView | null>(null);
  const [next, setNext] = useState<string>();
  const { draft: typed, change: setTyped, receipt, begin } = useSavedField(`guest-link:${group.id}`);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<MessageKey | null>(null);
  const [asking, setAsking] = useState<"turnOn" | "end" | { id: string; name: string } | null>(null);
  const dialog = usePresence(asking);
  const newest = useRef(0);
  const joined = "joined" in group;
  const mayRemove = !joined || group.owner;
  const roomId = joined ? group.joined : group.hosted?.roomId;
  const { since, here } = group.visitors ?? {};
  const was = useRef(since);
  const on = link ? link.on : since !== undefined;
  const title = "name" in group ? group.name : undefined;
  const fits = link?.name ?? (on ? undefined : next);
  const name = fits && (typed ?? fits);

  // An older answer can still name a guest who is out by now, so only the newest one shows.
  const show = async (question: Promise<GuestLinkAnswer>) => {
    const mine = ++newest.current;
    const answer = await question;
    if ("problem" in answer) return answer.problem;
    if (mine === newest.current) setLink(answer.link);
    return null;
  };
  const read = async (id: string) => setProblem(await show(readGuestLink(id, joined)));
  const act = async (question: Promise<GuestLinkAnswer>) => {
    setBusy(true);
    setProblem(null);
    const failed = await show(question);
    setBusy(false);
    setProblem(failed);
    return failed;
  };
  const create = async (turnedOn = false) => {
    const done = begin();
    if (!done) return;
    const created = receipt();
    const failed = await act(makeGuestLink(group, (shared) => dispatch({ type: "groupPatched", group: shared }), name && linkName(name)));
    done();
    if (!failed) created();
    if (joined || failed !== "teamRoom.phoneOff" || turnedOn) return;
    setProblem(null);
    setAsking("turnOn");
  };
  const turnOn = async () => {
    setBusy(true);
    if (await turnOnPhoneAccess()) return create(true);
    setBusy(false);
    setProblem("teamRoom.phoneOff");
  };

  useEffect(() => {
    if (roomId && since !== undefined) void read(roomId);
    else if (was.current !== undefined) {
      newest.current++;
      setLink(null);
    }
    was.current = since;
  }, [roomId, since, here]);

  // The name a link would get. Without an answer there is no line, and Create makes the long link.
  useEffect(() => {
    if (since !== undefined) return;
    let latest = true;
    void readGuestLink(roomId ?? group.id, joined).then((answer) => latest && "link" in answer && setNext(answer.link.name));
    return () => { latest = false; };
  }, [roomId, since, title]);

  const confirm = () => {
    setAsking(null);
    if (asking === "turnOn") void turnOn();
    else if (roomId && asking) void act(asking === "end" ? endGuestLink(roomId, joined) : removeGuest(roomId, asking.id, joined));
  };
  const question = dialog.value;

  return (
    <div data-guest-link className="mt-2 flex flex-col items-start gap-2">
      {!on && (
        <>
          <p className={HINT}>{t("guestLink.before")} {t("guestLink.readers")}</p>
          {name !== undefined && <LinkName name={name} onName={setTyped} />}
          <button type="button" data-guest-create onClick={() => void create()} disabled={busy} className={CREATE}>{t("guestLink.create")}</button>
        </>
      )}
      {on && link && (
        <>
          {link.url ? (
            <div className="w-full"><RoomCode key={link.short ?? link.url} code={link.short ?? link.url} label={t("guestLink.link")} hint={`${t("guestLink.hint")} ${t("guestLink.readers")}`} /></div>
          ) : (
            <>
              <p className={HINT}>{t(link.open ? "teamRoom.phoneOff" : "guestLink.closed")}</p>
              {name !== undefined && <LinkName name={name} onName={setTyped} />}
              <button type="button" data-guest-create onClick={() => void create()} disabled={busy} className={CREATE}>{t(link.open ? "settings.devices.turnOn" : "guestLink.createNew")}</button>
            </>
          )}
          {link.guests.length > 0 ? (
            <ul className="w-full">
              {link.guests.map((guest) => (
                <li key={guest.id} data-guest className="flex min-h-[36px] items-center gap-2.5 text-[13.5px]">
                  <PersonFace name={guest.name} online={guest.here} />
                  <span className="min-w-0 flex-1 truncate text-ink">{guest.name}</span>
                  {mayRemove && <button
                    type="button"
                    onClick={() => setAsking({ id: guest.id, name: guest.name })}
                    disabled={busy}
                    aria-label={t("guestLink.remove", { name: guest.name })}
                    className="shrink-0 rounded-md px-2 py-1 text-[12px] font-medium text-accent-text hover:bg-raised disabled:opacity-40 pointer-coarse:min-h-11 pointer-coarse:px-3"
                  >
                    {t("teamRoom.remove")}
                  </button>}
                </li>
              ))}
            </ul>
          ) : <p className={HINT}>{t("guestLink.nobody")}</p>}
          <button type="button" data-guest-end onClick={() => setAsking("end")} disabled={busy} className="text-[13px] font-medium text-danger hover:underline disabled:opacity-40 pointer-coarse:min-h-11">{t("guestLink.end")}</button>
        </>
      )}
      {problem && <p role="alert" className="text-[12.5px] text-danger">{t(problem)}</p>}
      {!joined && problem === "teamRoom.phoneOff" && (
        <button type="button" onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "companion" })} className="text-[12.5px] font-medium text-accent hover:underline">
          {t("teamRoom.openPhoneAccess")}
        </button>
      )}
      {problem && on && !link && roomId && (
        <button type="button" onClick={() => void read(roomId)} className="text-[12.5px] font-medium text-accent hover:underline">{t("connector.tryAgain")}</button>
      )}
      {dialog.mounted && question && (
        <ConfirmDialog
          closing={dialog.closing}
          title={question === "turnOn" ? t("teamRoom.turnOnTitle") : question === "end" ? t("guestLink.endTitle") : t("teamRoom.removeTitle", { name: question.name })}
          body={t(question === "turnOn" ? "guestLink.turnOnBody" : question === "end" ? "guestLink.endBody" : "guestLink.removeBody")}
          confirmLabel={t(question === "turnOn" ? "guestLink.turnOn" : question === "end" ? "guestLink.end" : "teamRoom.remove")}
          danger={question !== "turnOn"}
          onCancel={() => setAsking(null)}
          onConfirm={confirm}
        />
      )}
    </div>
  );
}
