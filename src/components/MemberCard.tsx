import { memo, useId, type KeyboardEvent, type MouseEvent, type TouchEvent } from "react";
import { ChevronDown, Loader, MoreHorizontal } from "lucide-react";

import { SOFT_CHIP } from "@/lib/chip-style";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import { listedSessionId } from "@/lib/worker-runs";
import { isRealTime } from "../../shared/real-time";
import { PersonFace, RoomBotAvatar } from "./Avatar";
import { MemberWorkerRows, type MemberWorkerItem, type MemberWorkersData } from "./MemberWorkers";
import { holdToOpen, isTouchPrimary } from "./MessageMenu";
import { ProviderBrandMark } from "./ProviderIcons";
import { RoomOwnName } from "./RoomOwnName";
import { JOB_LABEL, type PeopleRosterBot, type PeopleRosterPerson } from "./WorkerRows";

export type MemberMenu = { key: string; label: string; x: number; y: number; opener: HTMLElement; anchor: string; align?: "right" };
interface MenuProps {
  menuKey: string;
  label?: string;
  open: boolean;
  phone: boolean;
  setMenu: (menu: MemberMenu | null) => void;
}

const ROW_CONTROL = 'button:not([data-member-toggle]), input, textarea, [role="switch"]';

function memberMenu({ menuKey: key, label, open, phone, setMenu }: MenuProps) {
  if (!label) return {};
  const show = (x: number, y: number, opener: HTMLElement) => setMenu({ key, label, x, y, opener, anchor: "[data-member]" });
  const hold = holdToOpen(show);
  const events = {
    ...hold,
    onTouchStart: (e: TouchEvent<HTMLElement>) => {
      if (e.target instanceof Element && e.target.closest(ROW_CONTROL)) return;
      hold.onTouchStart?.(e);
    },
    onContextMenu: (e: MouseEvent<HTMLElement>) => {
      if (isTouchPrimary() || !(e.target instanceof Element) || e.target.closest(ROW_CONTROL)) return;
      e.preventDefault();
      e.stopPropagation();
      show(e.clientX, e.clientY, e.currentTarget);
    },
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
      if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
      if (!(e.target instanceof HTMLElement) || e.target.closest(ROW_CONTROL)) return;
      e.preventDefault();
      const rect = e.currentTarget.getBoundingClientRect();
      show(rect.left + rect.width / 2, rect.top + rect.height / 2, e.target);
    },
  };
  const more = (
    <button
      type="button"
      data-member-more
      data-list-press={key}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={label}
      onMouseDown={(e) => { if (open) e.stopPropagation(); }}
      onClick={(e) => {
        if (open) return setMenu(null);
        const rect = e.currentTarget.getBoundingClientRect();
        // Escape restores keyboard focus. Mouse opens return to the row so the dots can hide again.
        const opener = phone || e.detail === 0 ? e.currentTarget : e.currentTarget.closest<HTMLElement>("[data-member]")!;
        setMenu({ key, label, x: rect.right, y: rect.bottom + 4, opener, anchor: "[data-member-more]", align: "right" });
      }}
      className={cn(
        "flex size-7 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-control hover:text-ink",
        !phone && !open && "opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100",
        open && "bg-raised text-ink",
      )}
    >
      <MoreHorizontal size={16} />
    </button>
  );
  return { events, more };
}

const DIM = "shrink-0 text-(--member-dim)";
const statusColor = { queued: "text-(--member-dim)", waiting: "text-warning", unreachable: "text-danger" } as const;

/** What a row ends on. The dots lie over its last part, and only that part hides under them. */
function RowEnd({ status, pc = "", since, shared }: { status: PeopleRosterBot["status"] | "unreachable"; pc?: string; since?: number; shared?: boolean }) {
  const { t } = useI18n();
  const start = status === "working" && since && isRealTime(since) ? new Date(since) : null;
  const time = start?.toTimeString().slice(0, 5);
  const last = !shared && "member-last";
  if (status === "idle") return shared ? <Shared /> : null;
  const words = `${t(JOB_LABEL[status], { name: pc })}${time ? ` ${t("show.workingSince", { time })}` : ""}`;
  return (
    <>
      {status === "working" ? (
        <span data-worker-state="working" role="img" aria-label={words} title={words} className="flex shrink-0 items-center gap-[5px] text-ink-secondary tabular-nums">
          <Loader size={14} aria-hidden className={cn("animate-spin text-accent-text", !time && last)} />
          {time && <time dateTime={start!.toISOString()} className={cn(last)}>{time}</time>}
        </span>
      ) : <span data-worker-state={status} title={words} className={cn("truncate", statusColor[status], last)}>{words}</span>}
      {shared && <Shared />}
    </>
  );
}

function Shared() {
  const { t } = useI18n();
  return <span data-bot-shared title={t("teamRoom.sharedEveryone")} className={cn(SOFT_CHIP, "member-last ml-2.5 h-[18px] rounded-[5px] bg-accent/14 text-[11px] font-medium")}>{t("teamRoom.shared")}</span>;
}

export interface MemberBotProps extends MenuProps {
  bot: PeopleRosterBot;
  shared: boolean;
  items?: MemberWorkerItem[];
  livePanes?: MemberWorkersData["livePanes"];
  onOpenTerminalPane?: MemberWorkersData["onOpenTerminalPane"];
  onClose?: () => void;
}

function sameMenu(a: MenuProps, b: MenuProps) {
  return a.menuKey === b.menuKey && a.label === b.label && a.open === b.open && a.phone === b.phone && a.setMenu === b.setMenu;
}

function sameWorkers(a: MemberBotProps, b: MemberBotProps) {
  if (a.items === b.items && a.livePanes === b.livePanes) return true;
  if (!a.items || a.items.length !== b.items?.length) return false;
  return a.items.every((item, i) => {
    const next = b.items?.[i];
    if (item.kind === "helper") {
      if (next?.kind !== "helper") return false;
      const x = item.job, y = next.job;
      return x.id === y.id && x.nick === y.nick && x.pc === y.pc && x.state === y.state && x.since === y.since;
    }
    if (next?.kind !== "run" || item.shown.state !== next.shown.state) return false;
    const x = item.shown.run, y = next.shown.run;
    return x.id === y.id && x.sessionId === y.sessionId && x.nick === y.nick && x.pc === y.pc && x.model === y.model
      && x.effort === y.effort && x.provider === y.provider && listedSessionId(x, a.livePanes ?? null) === listedSessionId(y, b.livePanes ?? null);
  });
}

function sameBot(a: MemberBotProps, b: MemberBotProps) {
  const x = a.bot, y = b.bot;
  if (!sameMenu(a, b) || a.shared !== b.shared || a.onOpenTerminalPane !== b.onOpenTerminalPane
    || a.onClose !== b.onClose || !sameWorkers(a, b)) return false;
  return x === y || (x.id === y.id && x.name === y.name && x.isLead === y.isLead && x.status === y.status && x.since === y.since
    && x.unreachablePc === y.unreachablePc && x.modelText === y.modelText && x.modelDriverKind === y.modelDriverKind
    && x.avatar.name === y.avatar.name && x.avatar.color === y.avatar.color && x.avatar.mascotStyle === y.avatar.mascotStyle
    && x.avatar.avatarUrl === y.avatar.avatarUrl && x.avatar.avatarCrop === y.avatar.avatarCrop && x.avatar.portrait === y.avatar.portrait);
}

export const MemberBot = memo(function MemberBot(props: MemberBotProps) {
  const { t } = useI18n();
  const { bot, items, livePanes, onOpenTerminalPane, onClose } = props;
  const { events, more } = memberMenu(props);
  return (
    <>
      <li data-member="bot" data-room-bot={bot.id} className={cn("member-row group/row hover:bg-raised/50", props.open && "bg-raised/50")} {...events}>
        <span className="member-avatar *:pointer-events-none"><RoomBotAvatar bot={bot.avatar} state="happy" size={20} /></span>
        <span className="member-bot">
          <span title={bot.name} className="member-name font-medium text-ink">{bot.name}</span>
          {bot.isLead && <span className={cn(DIM, "-ml-[3px]")}>{t("room.lead")}</span>}
          {bot.modelText && bot.modelDriverKind && (
            <span data-bot-model-line title={bot.modelText}><ProviderBrandMark driverKind={bot.modelDriverKind} size={14} /><span>{bot.modelText}</span></span>
          )}
        </span>
        <span className="member-end"><RowEnd status={bot.unreachablePc === undefined ? bot.status : "unreachable"} pc={bot.unreachablePc} since={bot.since} shared={props.shared} /></span>
        {more}
      </li>
      <MemberWorkerRows items={items} livePanes={livePanes ?? null} onOpenTerminalPane={onOpenTerminalPane} onClose={onClose} />
    </>
  );
}, sameBot);

interface MemberCardProps extends MenuProps {
  person: PeopleRosterPerson;
  bots: MemberBotProps[];
  selfName?: string;
  selfFallback?: string;
  folded: boolean;
  toggle: (id: string) => void;
}

export const MemberCard = memo(function MemberCard(props: MemberCardProps) {
  const { t } = useI18n();
  const id = useId();
  const { person, bots, selfName, selfFallback, folded, toggle } = props;
  const { events, more } = memberMenu(props);
  const count = bots.length;
  const toggleId = count ? `${id}-toggle` : undefined;
  const Caption = count ? "label" : "span";
  const total = t(count === 1 ? "usage.desk.botOne" : "usage.desk.bots", { count });
  const busy = (["waiting", "working", "queued"] as const).find((state) => bots.some(({ bot }) => bot.unreachablePc === undefined && bot.status === state));
  const away = bots.every(({ bot }) => bot.unreachablePc !== undefined);
  return (
    <li data-member-card={person.id}>
      <div data-member="person" className={cn("member-row group/row", more && "hover:bg-raised/50", props.open && "bg-raised/50")} {...events}>
        {count > 0 ? (
          <button type="button" data-member-toggle id={toggleId} aria-label={`${person.name}, ${total}`} aria-expanded={!folded} aria-controls={id}
            onClick={() => toggle(person.id)} className="rounded-[3px] text-(--member-dim) hover:text-ink">
            <ChevronDown size={10} strokeWidth={2.6} aria-hidden className={folded ? "-rotate-90" : undefined} />
          </button>
        ) : <span className="member-gap" />}
        {selfName !== undefined ? (
          <RoomOwnName compact name={selfName} fallback={selfFallback} online={person.here} imageUrl={person.photo} toggleId={toggleId} />
        ) : (
          <Caption htmlFor={toggleId} className="member-caption">
            <PersonFace name={person.name} imageUrl={person.photo} online={person.here} size={22} />
            <span className="member-name font-medium text-ink" title={person.name}>{person.name}</span>
            {person.role && <span className={cn(DIM, "-ml-[3px]")}>{person.role}</span>}
          </Caption>
        )}
        {count > 0 && folded && (
          <label htmlFor={toggleId} className="member-end">
            {busy || away ? <RowEnd status={busy ?? "unreachable"} pc={bots[0]!.bot.unreachablePc || person.name} /> : <span className={cn(DIM, "member-last")}>{total}</span>}
          </label>
        )}
        {more}
      </div>
      {count > 0 && <ul id={id} aria-label={person.name} hidden={folded}>{bots.map((props) => <MemberBot key={props.bot.id} {...props} />)}</ul>}
    </li>
  );
}, (a, b) => {
  const x = a.person, y = b.person;
  return sameMenu(a, b) && a.selfName === b.selfName && a.selfFallback === b.selfFallback && a.folded === b.folded && a.toggle === b.toggle
    && x.id === y.id && x.name === y.name && x.role === y.role && x.here === y.here && x.photo === y.photo
    && a.bots.length === b.bots.length && a.bots.every((bot, i) => sameBot(bot, b.bots[i]!));
});
