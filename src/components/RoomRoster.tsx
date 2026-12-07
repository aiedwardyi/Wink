// Group Details' nested roster parts: a person's bots as sub-rows that fold to their faces, and bots whose owner is not in the group.
import { useRef, useState, type FocusEvent, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";

import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import { keepOrder, rowKey, type RosterHead } from "@/lib/room-roster";

import { RoomBotAvatar, type RoomBotLook } from "./Avatar";
import { DETAILS_ROW } from "./BotDetailsRows";
import { Fold } from "./Fold";

export const SUB_LIST = "mt-1 pl-[34px]";
export const SUB_ROW = "flex items-center gap-2.5 py-1.5";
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
    <button type="button" data-roster-fold aria-expanded={open} aria-controls={controls} aria-label={t("teamRoom.botsOf", { name })} onClick={onToggle} className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 hover:bg-control">
      {!open && (
        <span data-roster-faces className="flex shrink-0 -space-x-[5px]">
          {bots.slice(0, FACES).map((bot) => <RoomBotAvatar key={bot.id} bot={bot} state="happy" size={20} motion="none" motionKey={0} animated={false} />)}
        </span>
      )}
      {!open && bots.length > FACES && <span className="text-[12px] text-ink-secondary">+{bots.length - FACES}</span>}
      <ChevronDown size={14} aria-hidden="true" className={cn("shrink-0 text-ink-secondary transition-transform motion-reduce:transition-none", open && "rotate-180")} />
    </button>
  );
}

export function RosterBots({ id, open, name, children }: { id: string; open: boolean; name: string; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <Fold open={open} id={id}>
      <ul aria-label={t("teamRoom.botsOf", { name })} className={SUB_LIST}>{children}</ul>
    </Fold>
  );
}

/** Your bots under your name fold like anyone's; + Add bot stays out of the fold. */
export function OwnBots({ id, open, add, children }: { id: string; open: boolean; add?: ReactNode; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <>
      <Fold open={open} id={id}>
        <ul aria-label={t("chrome.bots")} className={SUB_LIST}>{children}</ul>
      </Fold>
      {add && <div className="py-1.5 pl-[34px]">{add}</div>}
    </>
  );
}

export function StrayBots({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  return (
    <li data-roster-strays className={`${DETAILS_ROW} py-2`}>
      <span className="text-[13px] text-ink-secondary">{t("teamRoom.notInGroup")}</span>
      <ul aria-label={t("teamRoom.notInGroup")} className="mt-1">{children}</ul>
    </li>
  );
}
