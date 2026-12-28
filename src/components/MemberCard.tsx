import { memo, useId, type KeyboardEvent, type MouseEvent, type TouchEvent } from "react";
import { Activity, ChevronDown, CircleHelp, Clock3, MonitorOff, MoreHorizontal } from "lucide-react";

import { DEMO_CHIP, SOFT_CHIP } from "@/lib/chip-style";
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

function SharedBots({ count }: { count: number }) {
  const { t } = useI18n();
  return (
    <span data-bot-shared title={t("teamRoom.sharedEveryone")} className={cn(SOFT_CHIP, "h-5 rounded-md text-[11.5px]")}>
      {count > 1 ? t("show.botsShared", { count }) : t("teamRoom.shared")}
    </span>
  );
}

function Away({ name }: { name: string }) {
  const { t } = useI18n();
  return (
    <span data-worker-state="unreachable" className="flex min-w-0 items-center gap-1 text-ink-secondary">
      <MonitorOff size={14} aria-hidden className="shrink-0" />
      <span className="wrap-anywhere">{t("groupJobs.cantReach", { name })}</span>
    </span>
  );
}

const states = {
  working: { icon: Activity, color: "text-accent-text" },
  queued: { icon: Clock3, color: "text-ink-secondary" },
  waiting: { icon: CircleHelp, color: "text-warning" },
} as const;

function BotStatus({ status, since }: Pick<PeopleRosterBot, "status" | "since">) {
  const { t } = useI18n();
  if (status === "idle") return null;
  const { icon: Icon, color } = states[status];
  const start = status === "working" && since && isRealTime(since) ? new Date(since) : null;
  return (
    <>
      <span data-worker-state={status} className={cn("inline-flex items-center gap-1 font-medium", color)}>
        <Icon size={14} aria-hidden className="shrink-0" />
        {t(JOB_LABEL[status])}
      </span>
      {start && <time dateTime={start.toISOString()} className="text-ink-secondary">{t("show.workingSince", { time: start.toTimeString().slice(0, 5) })}</time>}
    </>
  );
}

export interface MemberBotProps extends MenuProps {
  bot: PeopleRosterBot;
  wide: boolean;
  shared: boolean;
  items?: MemberWorkerItem[];
  workerOwner?: string;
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
  if (!sameMenu(a, b) || a.wide !== b.wide || a.shared !== b.shared || a.workerOwner !== b.workerOwner
    || a.onOpenTerminalPane !== b.onOpenTerminalPane || a.onClose !== b.onClose || !sameWorkers(a, b)) return false;
  return x === y || (x.id === y.id && x.name === y.name && x.isLead === y.isLead && x.status === y.status && x.since === y.since
    && x.unreachablePc === y.unreachablePc && x.modelText === y.modelText && x.modelDriverKind === y.modelDriverKind
    && x.avatar.name === y.avatar.name && x.avatar.color === y.avatar.color && x.avatar.mascotStyle === y.avatar.mascotStyle
    && x.avatar.avatarUrl === y.avatar.avatarUrl && x.avatar.avatarCrop === y.avatar.avatarCrop && x.avatar.portrait === y.avatar.portrait);
}

export const MemberBot = memo(function MemberBot(props: MemberBotProps & { allAway?: boolean; allShared?: boolean }) {
  const { t } = useI18n();
  const { bot, items, livePanes, onOpenTerminalPane, onClose, allShared, allAway } = props;
  const { events, more } = memberMenu(props);
  const away = bot.unreachablePc !== undefined;
  const working = !away && bot.status === "working" ? t("workers.working") : undefined;
  const shared = props.shared && !allShared;
  const status = away ? !allAway : bot.status !== "idle";
  return (
    <>
      <li data-member="bot" data-room-bot={bot.id} data-wide={props.wide || undefined} {...events}>
        <div className={cn("member-bot group/row hover:bg-raised/50", props.open && "bg-raised/50")}>
          <span role={working && "img"} aria-label={working} title={working} className="member-avatar flex *:pointer-events-none">
            <RoomBotAvatar bot={bot.avatar} state="happy" size={32} orbitRing={working ? "still" : false} />
          </span>
          <span className="member-bot-name flex min-w-0 flex-wrap items-center gap-x-1.5">
            <span title={bot.name} className="truncate font-medium text-ink">{bot.name}</span>
            {bot.isLead && <span className={DEMO_CHIP}>{t("room.lead")}</span>}
          </span>
          {bot.modelText && bot.modelDriverKind && (
            <span data-bot-model-line title={bot.modelText} className="flex min-w-0 items-center gap-1 text-ink-secondary">
              <ProviderBrandMark driverKind={bot.modelDriverKind} size={14} className="shrink-0" />
              <span className="wrap-anywhere">{bot.modelText}</span>
            </span>
          )}
          {(status || shared) && (
            <span className="member-signs flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
              {status && (away ? <Away name={bot.unreachablePc!} /> : <BotStatus status={bot.status} since={bot.since} />)}
              {shared && <SharedBots count={1} />}
            </span>
          )}
          {more}
        </div>
      </li>
      <MemberWorkerRows items={items} botName={props.wide ? undefined : props.workerOwner} livePanes={livePanes ?? null} onOpenTerminalPane={onOpenTerminalPane} onClose={onClose} />
    </>
  );
}, (a, b) => a.allAway === b.allAway && a.allShared === b.allShared && sameBot(a, b));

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
  const allAway = count > 0 && bots.every(({ bot }) => bot.unreachablePc !== undefined);
  const allShared = count > 1 && bots.every(({ shared }) => shared);
  const busy = folded && (["waiting", "working", "queued"] as const).find((state) => bots.some(({ bot }) => bot.unreachablePc === undefined && bot.status === state));
  const total = t(count === 1 ? "usage.desk.botOne" : "usage.desk.bots", { count });
  return (
    <li data-member-card={person.id}>
      <div data-member="person" className={cn("member-head group/row", more && "hover:bg-raised/50", props.open && "bg-raised/50")} {...events}>
        <div className="member-details">
          {selfName !== undefined ? (
            <RoomOwnName compact name={selfName} fallback={selfFallback} online={person.here} imageUrl={person.photo} toggleId={toggleId} />
          ) : (
            <Caption htmlFor={toggleId} className="flex min-w-0 flex-1 items-center gap-2.5">
              <PersonFace name={person.name} imageUrl={person.photo} online={person.here} />
              <span className="member-name truncate font-medium text-ink" title={person.name}>{person.name}</span>
              {person.role && <span className="shrink-0 text-[12px] text-ink-secondary">{person.role}</span>}
            </Caption>
          )}
          {(allAway || allShared || folded) && (
            <label htmlFor={toggleId} className="member-summary flex min-w-0 flex-wrap items-center justify-end gap-1.5">
              {allAway && <Away name={bots[0]!.bot.unreachablePc || person.name} />}
              {busy && <BotStatus status={busy} />}
              {allShared && <SharedBots count={count} />}
              {folded && !busy && !allAway && !allShared && <span className="text-ink-secondary">{total}</span>}
            </label>
          )}
        </div>
        {count > 0 && (
          <button type="button" data-member-toggle id={toggleId} aria-label={`${person.name}, ${total}`} aria-expanded={!folded} aria-controls={id}
            onClick={() => toggle(person.id)} className="flex size-7 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:text-ink">
            <ChevronDown size={15} aria-hidden className={folded ? "-rotate-90" : undefined} />
          </button>
        )}
        {more}
      </div>
      {count > 0 && (
        <ul id={id} aria-label={person.name} className="member-bots" hidden={folded}>
          {bots.map((props) => <MemberBot key={props.bot.id} {...props} allAway={allAway} allShared={allShared} />)}
        </ul>
      )}
    </li>
  );
}, (a, b) => {
  const x = a.person, y = b.person;
  return sameMenu(a, b) && a.selfName === b.selfName && a.selfFallback === b.selfFallback && a.folded === b.folded && a.toggle === b.toggle
    && x.id === y.id && x.name === y.name && x.role === y.role && x.here === y.here && x.photo === y.photo
    && a.bots.length === b.bots.length && a.bots.every((bot, i) => sameBot(bot, b.bots[i]!));
});
