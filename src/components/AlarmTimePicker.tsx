import { ChevronDown, X } from "lucide-react";
import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { createPortal } from "react-dom";

import { CARD_BUTTON, PRIMARY_BUTTON } from "@/lib/button-style";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import { lockAxis, PHONE_SHEET_MAX, type SwipeAxis } from "@/lib/phone-swipe";
import { useBackLayer } from "@/lib/use-back-layer";
import { usePresence } from "@/lib/use-presence";

const ROW = 44;
const two = (n: number) => String(n).padStart(2, "0");

function Wheel({ label, value, min = 0, max, periods, onChange }: {
  label: string; value: number; min?: number; max: number; periods?: string[]; onChange: (value: number) => void;
}) {
  const drag = useRef<{ id: number; x: number; y: number; start: number; tap: number; axis: SwipeAxis } | null>(null);
  const size = max - min + 1;
  const wrap = (n: number) => min + ((n - min) % size + size) % size;
  const show = (n: number) => periods ? periods[n] : min ? String(wrap(n)) : two(wrap(n));
  const select = (n: number) => onChange(periods ? Math.max(min, Math.min(max, n)) : wrap(n));
  const move = (event: PointerEvent, end: boolean) => {
    const from = drag.current;
    if (!from || from.id !== event.pointerId) return;
    const travel = from.y - event.clientY;
    from.axis ??= lockAxis(event.clientX - from.x, travel);
    if (from.axis === "y") select(from.start + Math.round(travel / ROW));
    else if (end && !from.axis && show(from.start + from.tap)) select(from.start + from.tap);
    if (end) drag.current = null;
  };
  return (
    <div role="spinbutton" tabIndex={0} aria-label={label} aria-valuemin={min} aria-valuemax={max}
      aria-valuenow={value} aria-valuetext={show(value)} aria-description={periods?.[value]}
      className="flex-1 touch-none select-none rounded-lg text-center tabular-nums"
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) return;
        const tap = event.target instanceof HTMLElement ? Number(event.target.dataset.step ?? 0) : 0;
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, start: value, tap, axis: null };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => move(event, false)}
      onPointerUp={event => move(event, true)}
      onLostPointerCapture={event => { if (event.pointerId === drag.current?.id) drag.current = null; }}
      onKeyDown={event => {
        const next = event.key === "ArrowUp" ? value + 1 : event.key === "ArrowDown" ? value - 1
          : event.key === "PageUp" ? value + 5 : event.key === "PageDown" ? value - 5
          : event.key === "Home" ? min : event.key === "End" ? max : undefined;
        if (next === undefined) return;
        event.preventDefault();
        select(next);
      }}>
      {[-2, -1, 0, 1, 2].map(step => (
        <span key={step} aria-hidden="true" data-step={step} style={{ height: ROW }}
          className={cn("flex items-center justify-center text-ink-secondary",
            Math.abs(step) === 2 ? "text-[17px] [@media(max-height:400px)]:hidden" : "text-[20px]",
            !step && "text-[28px] font-semibold text-accent-text")}>{show(value + step)}</span>
      ))}
    </div>
  );
}

export function AlarmTimePicker({ label, time, display, twelve, className, onChange }: {
  label: string; time: string; display: string; twelve: boolean; className: string; onChange: (time: string) => void;
}) {
  const { t, locale } = useI18n();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const wheels = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const { mounted, closing, value } = usePresence(draft);
  const open = draft !== null;
  const close = () => setDraft(null);
  useBackLayer(open, close);
  useLayoutEffect(() => {
    if (!open) return;
    const field = trigger.current;
    const sheet = panel.current!;
    const row = wheels.current!;
    row.querySelector<HTMLElement>('[role="spinbutton"]')!.focus();
    // Chrome takes the next tap to stop a fling unless the wheel owns the move.
    const turn = (event: TouchEvent) => { if (event.cancelable) event.preventDefault(); };
    row.addEventListener("touchmove", turn, { passive: false });
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
      } else if (event.key === "Tab") {
        const [first, last] = sheet.querySelectorAll("button");
        if (!sheet.contains(document.activeElement) || document.activeElement === (event.shiftKey ? first : last)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
      }
    };
    window.addEventListener("keydown", key, true);
    return () => {
      row.removeEventListener("touchmove", turn);
      window.removeEventListener("keydown", key, true);
      field?.focus({ preventScroll: true });
    };
  }, [open]);

  const [hour, minute] = (value ?? time).split(":").map(Number);
  const period = Math.floor(hour / 12);
  const setHour = (h: number) => setDraft(`${two(h)}:${two(minute)}`);
  const periods = [t("bot.alarmAm"), t("bot.alarmPm")];
  const half = twelve && <Wheel label={periods.join("/")} value={period} max={1} periods={periods} onChange={p => setHour(p * 12 + hour % 12)} />;
  return (
    <>
      <input type="hidden" name="time" value={time} />
      <button ref={trigger} type="button" aria-label={`${label} ${display}`} aria-haspopup="dialog" aria-expanded={open}
        className={cn(className, "flex min-h-11 items-center justify-between")} onClick={() => setDraft(time)}>
        {display}
        <ChevronDown size={12} aria-hidden="true" className="shrink-0 text-ink-secondary" />
      </button>
      {mounted && createPortal(
        <div data-closing={closing || undefined} inert={closing} data-no-swipe=""
          className="animate-fade-in fixed inset-0 z-50 flex items-end justify-center bg-black/55 backdrop-blur-[2px]"
          onClick={event => { if (event.target === event.currentTarget) close(); }}>
          <div ref={panel} role={closing ? undefined : "dialog"} aria-modal={!closing || undefined} aria-label={label}
            style={{ maxWidth: PHONE_SHEET_MAX }}
            className="animate-pop-in max-h-dvh w-full overflow-y-auto overscroll-contain rounded-t-[24px] border border-hairline/50 bg-panel px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-3 shadow-2xl shadow-black/50">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-[17px] font-semibold text-ink">{label}</h2>
              <button type="button" aria-label={t("workers.close")} onClick={close} className="flex size-11 items-center justify-center rounded-full text-ink-secondary hover:bg-raised hover:text-ink">
                <X size={18} aria-hidden="true" />
              </button>
            </div>
            <div className="relative flex items-center">
              <div aria-hidden="true" className="absolute inset-x-0 rounded-lg bg-card" style={{ height: ROW }} />
              {/* Back mid-drag must release pointer capture before the exit fade. */}
              <div ref={wheels} key={closing ? "closing" : "open"} className="relative flex w-full">
                {locale === "ko" && half}
                <Wheel label={t("bot.alarmHour")} min={twelve ? 1 : 0} max={twelve ? 12 : 23} value={twelve ? hour % 12 || 12 : hour}
                  onChange={h => setHour(twelve ? period * 12 + h % 12 : h)} />
                <span aria-hidden="true" className="pointer-events-none relative flex w-0 items-center justify-center text-[28px] font-semibold text-accent-text">:</span>
                <Wheel label={t("bot.alarmMinute")} value={minute} max={59} onChange={m => setDraft(`${two(hour)}:${two(m)}`)} />
                {locale === "en" && half}
              </div>
            </div>
            <button type="button" className={cn(CARD_BUTTON, PRIMARY_BUTTON, "mt-4 h-12 w-full text-[14px] font-semibold")}
              onClick={() => { if (draft) onChange(draft); close(); }}>{t("workers.done")}</button>
          </div>
        </div>,
        document.fullscreenElement ?? document.body,
      )}
    </>
  );
}
