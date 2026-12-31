// Room creation and details share the same bot rows.
import { useRef, useState, type ReactNode } from "react";
import { Check } from "lucide-react";
import type { Bot } from "@/state/store";
import { BotAvatar } from "./Avatar";
import { BotModelLine } from "./BotModelLine";
import { cn } from "@/lib/cn";
import { MENU_ITEM_HOVER } from "@/lib/menu-style";
import { PRIMARY_BUTTON } from "@/lib/button-style";
import { useI18n } from "@/lib/i18n";
import { answerOrderKey, answerOrderVars } from "@/lib/room-members";
import type { BotsDraft } from "./RoomDetailsBots";

const FILTER_FROM = 8;

export function BotPickerList({
  bots,
  picked,
  onToggle,
  emptyHint,
  className,
  ordered = false,
  locked,
  disabled = false,
}: {
  bots: Bot[];
  picked: Set<string>;
  onToggle: (id: string) => void;
  /** shown in place of the list when there is nothing to pick from */
  emptyHint: string;
  className?: string;
  /** label each ticked bot with its place in the tick order */
  ordered?: boolean;
  /** already in: shown ticked, not untickable here */
  locked?: ReadonlySet<string>;
  disabled?: boolean;
}) {
  const { t, locale } = useI18n();
  const [query, setQuery] = useState("");
  const order = ordered ? [...picked] : [];
  const filterable = bots.length >= FILTER_FROM;
  const needle = filterable ? query.trim().toLowerCase() : "";
  const shown = needle ? bots.filter((b) => b.name.toLowerCase().includes(needle)) : bots;
  return (
    <>
    {filterable && (
      <input
        data-bot-filter
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={t("groupWizard.filterBots")}
        aria-label={t("groupWizard.filterBots")}
        className="mb-1 w-full rounded-lg bg-raised/70 px-3 py-2 text-[13px] max-md:text-[16px] text-ink placeholder:text-ink-secondary focus:outline-none"
      />
    )}
    <div className={cn("flex max-h-64 flex-col gap-0.5 overflow-y-auto", className)}>
      {bots.length === 0 && <div className="px-2 py-4 text-center text-[13px] text-ink-secondary">{emptyHint}</div>}
      {bots.length > 0 && shown.length === 0 && <div className="px-2 py-4 text-center text-[13px] text-ink-secondary">{t("groupWizard.noMatch")}</div>}
      {shown.map((b) => (
        <button
          key={b.id}
          type="button"
          data-list-press={b.id}
          onClick={() => onToggle(b.id)}
          disabled={disabled || locked?.has(b.id)}
          role="checkbox"
          aria-checked={picked.has(b.id)}
          className={cn("flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-left", MENU_ITEM_HOVER)}
        >
          <BotAvatar bot={b} state="happy" size={28} />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-baseline gap-1.5">
              <span className="min-w-0 truncate text-[13px] text-ink">{b.name}</span>
              {order.includes(b.id) && (
                <span className="shrink-0 text-[12px] text-ink-secondary">
                  {t(answerOrderKey(order.indexOf(b.id) + 1), answerOrderVars(locale, order.indexOf(b.id) + 1))}
                </span>
              )}
            </span>
            <BotModelLine bot={b} />
          </span>
          <span
            className={cn(
              "flex size-[18px] shrink-0 items-center justify-center rounded-full border",
              picked.has(b.id) ? "border-accent bg-accent text-accent-ink" : "border-hairline/60",
            )}
          >
            {picked.has(b.id) && <Check size={12} />}
          </span>
        </button>
      ))}
    </div>
    </>
  );
}

/** Add bot's list: a tap only ticks a bot, and Add sends the ticked ones once. `save` resolves false to keep the list open. */
export function AddBotPicker({ bots, members = [], draft, emptyHint, save, children }: {
  bots: Bot[];
  members?: readonly string[];
  draft: BotsDraft;
  emptyHint: string;
  save: (ids: string[]) => boolean | Promise<boolean>;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const { picked, setPicked, setAdding } = draft;
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const locked = new Set(members);
  const ids = picked.filter((id) => !locked.has(id) && bots.some((b) => b.id === id));
  const add = async () => {
    if (sending.current || !ids.length) return;
    sending.current = true;
    setBusy(true);
    try {
      if (await save(ids)) setAdding(false);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  return (
    <>
      <BotPickerList bots={bots} picked={new Set([...members, ...ids])} locked={locked} disabled={busy} emptyHint={emptyHint}
        onToggle={(id) => setPicked((old) => (old.includes(id) ? old.filter((each) => each !== id) : [...old, id]))} />
      {children}
      {bots.length > 0 && (
        <div className="mt-2 flex justify-end gap-2">
          <button type="button" onClick={() => setAdding(false)} disabled={busy} className="rounded-lg px-3 py-1.5 text-[13px] font-medium text-ink-secondary hover:text-ink">
            {t("groupWizard.cancel")}
          </button>
          <button type="button" data-confirm-add-bots onClick={() => void add()} disabled={busy || !ids.length} className={cn("rounded-lg px-3 py-1.5 text-[13px] font-semibold disabled:opacity-40", PRIMARY_BUTTON)}>
            {t("chrome.add")}
          </button>
        </div>
      )}
    </>
  );
}
