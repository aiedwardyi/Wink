// Group Details' nested roster parts: a person's bots in an inset tray that folds to their faces, and bots whose owner is not in the group.
import { useRef, useState, type FocusEvent, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";

import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import { keepOrder, rowKey, type RosterHead } from "@/lib/room-roster";

import { RoomBotAvatar, type RoomBotLook } from "./Avatar";
import { DETAILS_INSET, DETAILS_ROW } from "./BotDetailsRows";
import { Fold } from "./Fold";

const TRAY = cn(DETAILS_INSET, "overflow-clip");
const TRAY_LINE = "border-t border-hairline/40";
export const SUB_ROW = `flex items-center gap-2.5 ${TRAY_LINE} px-3 py-2 first:border-t-0`;
const FACES = 4;

/** Whose bots are folded; everyone starts open. */
export function useFolds() {
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const flip = (id: string) =>
    setFolded((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  return { isOpen: (id: string) => !folded.has(id), flip };
}

/** Rows hold still while the pointer or focus is in the list, so a rename never moves a button under them; A-Z lands once both leave. */
export function useHeldOrder<R extends RosterHead>(rows: R[]) {
  const [pointer, setPointer] = useState(false);
  const [focus, setFocus] = useState(false);
  const shown = useRef<string[]>([]);
  const held = pointer || focus ? keepOrder(rows, shown.current) : rows;
  shown.current = held.map(rowKey);
  const hold = {
    onPointerEnter: () => setPointer(true),
    onPointerLeave: () => setPointer(false),
    onFocus: () => setFocus(true),
    onBlur: (event: FocusEvent) => setFocus(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)),
  };
  return { rows: held, hold };
}

export function BotsToggle({ name, bots, open, controls, onToggle }: { name: string; bots: ReadonlyArray<RoomBotLook & { id: string }>; open: boolean; controls: string; onToggle: () => void }) {
  const { t } = useI18n();
  return (
    <button type="button" data-roster-fold aria-expanded={open} aria-controls={controls} aria-label={t("teamRoom.botsOf", { name })} onClick={onToggle} className="flex min-h-[32px] w-full items-center gap-2 px-3 py-1.5 text-left text-[12.5px] font-medium text-ink-secondary hover:text-ink">
      <span>{open ? `${t("chrome.bots")} (${bots.length})` : t("chrome.bots")}</span>
      {!open && (
        <span data-roster-faces className="flex shrink-0 -space-x-[5px]">
          {bots.slice(0, FACES).map((bot) => <RoomBotAvatar key={bot.id} bot={bot} state="happy" size={20} motion="none" motionKey={0} animated={false} />)}
        </span>
      )}
      {!open && bots.length > FACES && <span className="text-[12px] text-ink-secondary">+{bots.length - FACES}</span>}
      <ChevronDown size={14} aria-hidden="true" className={cn("ml-auto shrink-0 text-ink-secondary transition-transform motion-reduce:transition-none", open && "rotate-180")} />
    </button>
  );
}

/** `toggle` is the BotsToggle that heads the tray. */
export function RosterBots({ id, open, name, toggle, children }: { id: string; open: boolean; name: string; toggle: ReactNode; children: ReactNode }) {
  const { t } = useI18n();
  return <BotsTray id={id} open={open} label={t("teamRoom.botsOf", { name })} toggle={toggle}>{children}</BotsTray>;
}

/** Your bots under your name fold like anyone's; + Add bot stays out of the fold. */
export function OwnBots({ id, open, toggle, add, children }: { id: string; open: boolean; toggle?: ReactNode; add?: ReactNode; children: ReactNode }) {
  const { t } = useI18n();
  return <BotsTray id={id} open={open} label={t("chrome.bots")} toggle={toggle} add={add}>{children}</BotsTray>;
}

function BotsTray({ id, open, label, toggle, add, children }: { id: string; open: boolean; label: string; toggle?: ReactNode; add?: ReactNode; children: ReactNode }) {
  if (!toggle && !add) return null;
  return (
    <div data-roster-tray className={cn(TRAY, "mt-2")}>
      {toggle}
      <Fold open={open} id={id}>
        <ul aria-label={label} className={cn(toggle && TRAY_LINE)}>{children}</ul>
      </Fold>
      {add && <div className={cn(toggle && TRAY_LINE, "px-3 py-2")}>{add}</div>}
    </div>
  );
}

export function StrayBots({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  return (
    <li data-roster-strays className={`${DETAILS_ROW} py-2`}>
      <span className="text-[13px] text-ink-secondary">{t("teamRoom.notInGroup")}</span>
      <ul aria-label={t("teamRoom.notInGroup")} className={cn(TRAY, "mt-1")}>{children}</ul>
    </li>
  );
}
