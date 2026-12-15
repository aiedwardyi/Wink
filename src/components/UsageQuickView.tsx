// The compact desk for one chat's engine, grown out of the line that opened it.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, RefreshCw, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { localeTag, useI18n } from "@/lib/i18n";
import { EASE_ENTRANCE, MOTION_FAST_MS } from "@/lib/motion";
import { PHONE_SHEET_MAX, reducedMotion } from "@/lib/phone-swipe";
import { isTerminalSkin, useSkin } from "@/lib/skins";
import type { UsageBoard, UsageBoardAccount, UsageBoardEngine } from "@/lib/usage-board";
import { checkedMain, type UsageBoardState } from "@/lib/usage-board-client";
import { useBackLayer } from "@/lib/use-back-layer";
import { useIsPhone, useSheetSwipe } from "@/lib/use-phone-swipe";
import { useSpinUntilTurnEnds } from "@/lib/use-spin-until-turn-ends";
import { ordered, useUsageDrag } from "@/lib/use-usage-drag";
import { useVisibleClock } from "@/lib/use-visible-clock";
import { useStore } from "@/state/store";
import { refreshUsage, useAutoRefresh, useRefreshKey, useRefreshPending } from "@/lib/usage-auto-refresh";
import { ProviderBrandMark } from "./ProviderIcons";
import { rectToHost } from "./select-handles";
import { AccountGroup, AccountRow, ENGINE_DRIVER, engineName, Hero, mainFailedText, OrderFailed, type Clock } from "./UsageDesk";
import { usageAccounts } from "./usage-layout";
import "./UsageDesk.css";
import { trackFeature } from "@/lib/usage-stats";
import { SHORTCUTS, shortcutKeys, shortcutLabel } from "@/lib/shortcuts";

const HOUR = 3_600_000;
const GAP = 6;
const MESSAGE_KEPT = 48;
/** Phone: the All usage row, its rule and the view's border always show, so the view never shrinks to nothing. */
const FOOTER_KEPT = 51;
/** Hidden for the bars-first look: the hero and its chart stay in code, not rendered. */
const SHOW_QUICK_HERO = false;
/** Phone heights under this drop the header and seat Close beside All usage. */
const TIGHT = 320;
/** Phone heights from this up are limited by the 60% cap alone; the last message may sit under the view. */
const ROOMY = 600;

type Spot = { left: number; bottom: number; width: number; maxHeight: number; dimBottom: number };

/** Where the view may start: 48 px into the last message showing in the transcript (all of it when shorter). */
function keptTop(floor: number, page: Document, meterTop: number) {
  if (page !== document) {
    const list = page.querySelector<HTMLElement>(".messages-timeline-scroll");
    if (!list) return floor + MESSAGE_KEPT;
    const box = rectOf(list);
    const top = Math.max(floor, box.top);
    // Virtual rows can be out of order and extend behind the composer.
    let kept = top;
    for (const row of list.querySelectorAll<HTMLElement>("[data-message-role][data-message-id]")) {
      const rect = rectOf(row);
      const from = Math.max(rect.top, top);
      const to = Math.min(rect.bottom, box.bottom, meterTop);
      if (to > from) kept = Math.max(kept, Math.min(to, from + MESSAGE_KEPT));
    }
    return kept > top ? kept : top + MESSAGE_KEPT;
  }
  const transcript = document.querySelector("[data-orbit-transcript]");
  const box = transcript?.getBoundingClientRect();
  const top = Math.max(box?.top ?? floor, floor);
  if (!transcript || !box) return top + MESSAGE_KEPT;
  // Rows are display: contents, so a range measures what they paint.
  const range = document.createRange();
  const rows = transcript.querySelectorAll("[data-mid]");
  for (let i = rows.length - 1; i >= 0; i--) {
    range.selectNodeContents(rows[i]!);
    const rect = range.getBoundingClientRect?.();
    const from = Math.max(rect?.top ?? 0, top);
    const to = Math.min(rect?.bottom ?? 0, box.bottom);
    if (to > from) return from + Math.min(MESSAGE_KEPT, to - from);
    if ((rect?.bottom ?? 0) <= top && (rect?.height ?? 0) > 0) break;
  }
  return top + MESSAGE_KEPT;
}

/** A line inside the chat page knows its place in that page only. */
function rectOf(line: HTMLElement) {
  const rect = line.getBoundingClientRect();
  return line.ownerDocument === document ? rect : rectToHost(rect, line.ownerDocument);
}

/** Phone: at most 60% of the visual viewport, chrome included, with the last message still showing above it. */
function place(anchor: HTMLElement, phone: boolean, terminal: boolean): Spot {
  // Terminal skins seat the view flat on the whole status line, not on the ticker inside it.
  const seat = (terminal && anchor.closest<HTMLElement>(".term-status")) || anchor;
  const rect = rectOf(seat);
  const gap = terminal ? 0 : GAP;
  const viewport = window.visualViewport;
  const top = viewport?.offsetTop ?? 0;
  const height = viewport?.height ?? window.innerHeight;
  const bottom = window.innerHeight - rect.top + gap;
  if (phone) {
    const cap = height * 0.6;
    const room = rect.top - gap - (height >= ROOMY ? top : keptTop(top, anchor.ownerDocument, rect.top));
    const maxHeight = Math.max(FOOTER_KEPT, Math.floor(Math.min(cap, room)));
    const edge = terminal ? 0 : 16;
    const width = Math.min(PHONE_SHEET_MAX, window.innerWidth - 2 * edge);
    return { left: (window.innerWidth - width) / 2, bottom, width, maxHeight, dimBottom: window.innerHeight - rect.top };
  }
  const width = Math.min(380, window.innerWidth - 24);
  const left = Math.max(12, Math.min(rectOf(anchor).left - 4, window.innerWidth - width - 12));
  return { left, bottom, width, maxHeight: Math.max(0, Math.floor(rect.top - gap - top - 12)), dimBottom: 0 };
}

export function UsageQuickView({ engine, account, board, state, anchor, onClose, closing = false }: {
  engine: UsageBoardEngine; account: UsageBoardAccount; board: UsageBoard; state: UsageBoardState;
  anchor: RefObject<HTMLElement | null>; onClose: () => void; closing?: boolean;
}) {
  const { t, locale } = useI18n();
  useAutoRefresh(board, closing ? undefined : "quick");
  const { state: store, dispatch, refreshInstances } = useStore();
  const phone = useIsPhone();
  const terminal = isTerminalSkin(useSkin());
  const box = useRef<HTMLDivElement>(null);
  const [spot, setSpot] = useState<Spot | null>(null);
  const [viewedId, setViewedId] = useState(account.id);
  const viewed = engine.accounts.find((each) => each.id === viewedId) ?? account;
  const minute = useVisibleClock();
  const soon = viewed.windows.some((each) => each.resetsAt !== null && each.resetsAt > minute && each.resetsAt - minute < HOUR);
  const clock: Clock = { t, locale: localeTag(locale), now: useVisibleClock(soon) };
  const checked = checkedMain(state, engine.base);
  const drag = useUsageDrag([engine]);
  const accountOrder = drag.orders[engine.base];
  const shown = new Set(usageAccounts(engine).map((each) => each.id));
  const refreshing = [...useRefreshPending()].some((id) => shown.has(id));
  const spin = useSpinUntilTurnEnds(refreshing);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [museAuthFailed, setMuseAuthFailed] = useState(false);

  const refresh = async () => {
    trackFeature("usage.refresh");
    setRefreshFailed(false);
    setMuseAuthFailed(false);
    const outcome = await refreshUsage(store.instances, board, dispatch, shown);
    setMuseAuthFailed(outcome.museAuthFailed);
    setRefreshFailed(outcome.failed);
  };
  useRefreshKey(refreshing || closing ? null : () => void refresh());

  const close = (focus = true) => {
    onClose();
    if (focus) anchor.current?.focus();
  };
  const closeRef = useRef(close);
  useLayoutEffect(() => { closeRef.current = close; });
  useBackLayer(!closing, close);
  useSheetSwipe(box, phone && !closing && Boolean(spot), close, true);

  useLayoutEffect(() => {
    const update = () => {
      if (!anchor.current) return;
      const next = place(anchor.current, phone, terminal);
      setSpot((spot) => spot && (Object.keys(next) as (keyof Spot)[]).every((key) => spot[key] === next[key]) ? spot : next);
    };
    // The transcript may still be settling when the keyboard opens (it keeps to the bottom): measure again when it scrolls.
    const scrolled = (event: Event) => { if (!box.current?.contains(event.target as Node)) update(); };
    update();
    const viewport = window.visualViewport;
    window.addEventListener("resize", update);
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update);
    const page = anchor.current?.ownerDocument;
    document.addEventListener("scroll", scrolled, { capture: true, passive: true });
    if (page && page !== document) page.addEventListener("scroll", scrolled, { capture: true, passive: true });
    return () => {
      window.removeEventListener("resize", update);
      viewport?.removeEventListener("resize", update);
      viewport?.removeEventListener("scroll", update);
      document.removeEventListener("scroll", scrolled, { capture: true });
      if (page && page !== document) page.removeEventListener("scroll", scrolled, { capture: true });
    };
  }, [anchor, phone, terminal]);

  useLayoutEffect(() => {
    if (!spot || reducedMotion()) return;
    box.current?.animate?.([{ opacity: 0, transform: "translateY(6px) scale(0.98)" }, { opacity: 1, transform: "none" }], { duration: MOTION_FAST_MS, easing: EASE_ENTRANCE });
  }, [Boolean(spot)]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (closing) return;
    let pressedClose = false;
    // The page a line lies in hears its own presses and keys. It also repeats a press on its frame, which says less.
    const page = anchor.current?.ownerDocument;
    const frame = page?.defaultView?.frameElement;
    const away = (event: PointerEvent) => {
      const target = event.target as Node;
      if (target === frame) return;
      pressedClose = event.pointerType === "touch" && Boolean(box.current?.querySelector("[data-quick-close]")?.contains(target));
      if (box.current?.contains(target) || anchor.current?.contains(target)) return;
      // An open account menu inside the view is the top layer; its own listener closes it.
      if (box.current?.querySelector('[role="menu"]')) return;
      closeRef.current();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      closeRef.current();
    };
    // The view grows up from its line, so a refresh landing mid-tap moves Close from under the finger and its click lands beside it.
    const tapped = (event: MouseEvent) => {
      if (!pressedClose) return;
      pressedClose = false;
      if (event.target instanceof Node && box.current?.querySelector("[data-quick-close]")?.contains(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current();
    };
    const cancelled = () => { pressedClose = false; };
    const layoutChanged = () => closeRef.current(false);
    window.addEventListener("orbit:close-usage-quick", layoutChanged);
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("pointercancel", cancelled, true);
    document.addEventListener("click", tapped, true);
    document.addEventListener("keydown", key);
    if (frame) {
      page!.addEventListener("pointerdown", away, true);
      page!.addEventListener("keydown", key);
    }
    return () => {
      window.removeEventListener("orbit:close-usage-quick", layoutChanged);
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("pointercancel", cancelled, true);
      document.removeEventListener("click", tapped, true);
      document.removeEventListener("keydown", key);
      page?.removeEventListener("pointerdown", away, true);
      page?.removeEventListener("keydown", key);
    };
  }, [anchor, closing]);

  const settings = (section: "usage" | "connections") => {
    close(false);
    dispatch({ type: "toggleAppSettings", open: true, section });
  };

  if (!spot) return null;
  const tight = phone && spot.maxHeight < TIGHT;
  // No room for one line (the scroll area's own padding is 24 px): only All usage and Close show.
  const bare = tight && spot.maxHeight < FOOTER_KEPT + 24;
  const closeButton = (
    <button type="button" data-quick-close="" aria-label={t("usage.chat.close")} onClick={() => close()}
      className="inline-flex size-7 shrink-0 items-center justify-center rounded-[3px] [corner-shape:bevel] text-ink-secondary hover:bg-control hover:text-ink focus-visible:bg-control focus-visible:text-ink [@media(pointer:coarse)]:size-11">
      <X size={15} aria-hidden="true" />
    </button>
  );
  const buttons = <>
    <button type="button" data-usage-refresh="" disabled={refreshing} aria-busy={refreshing} aria-label={t("usage.desk.refresh")} title={t("usage.desk.refresh")} data-tip-key={shortcutLabel("usageRefresh")} aria-keyshortcuts={SHORTCUTS.usageRefresh.join("+")} onClick={() => void refresh()}
      className="inline-flex size-7 shrink-0 items-center justify-center rounded-[3px] [corner-shape:bevel] text-ink-secondary hover:bg-raised-hover [@media(pointer:coarse)]:size-11">
      <RefreshCw size={14} aria-hidden="true" className={cn(spin.spinning && "motion-safe:animate-spin")} onAnimationIteration={spin.onAnimationIteration} />
    </button>
    {closeButton}
  </>;
  return createPortal(
    <>
      {phone && <div aria-hidden="true" data-closing={closing || undefined} inert={closing || undefined} className="animate-fade-in fixed inset-x-0 top-0 z-50 bg-black/55" style={{ bottom: spot.dimBottom }} />}
      <div ref={box} role="dialog" aria-label={t("usage.chat.quickTitle")} data-usage-quick="" data-usage-desk="" data-closing={closing || undefined} inert={closing || undefined}
        className={cn("fixed z-50 flex flex-col overflow-hidden border border-hairline/60 bg-panel shadow-2xl",
          terminal ? "rounded-none" : "rounded-[6px] [corner-shape:bevel]")}
        style={{ left: spot.left, bottom: spot.bottom, width: spot.width, maxHeight: spot.maxHeight }}>
        {!tight && <div className="flex shrink-0 items-center gap-2 py-1 pl-4 pr-1.5">
          <span data-engine-mark="" className={cn("flex shrink-0", terminal && "usage-glyphs w-[3ch] text-[12px]")}><ProviderBrandMark driverKind={ENGINE_DRIVER[engine.engine] ?? engine.engine} size={16} /></span>
          <span data-engine-name="" className="min-w-0 flex-1 truncate text-[14px] font-semibold text-ink">{engineName(engine.engine)}</span>
          {buttons}
        </div>}
        <div data-quick-scroll="" data-usage-engine={engine.engine} data-usage-base={engine.base} ref={drag.ref} onPointerDown={drag.onPointerDown} onKeyDown={drag.onKeyDown} className={cn("flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-4 pb-3", tight && "pt-3", bare && "hidden")}>
          {SHOW_QUICK_HERO && <Hero key={engine.base} engine={engine} account={viewed} accounts={ordered(engine.accounts, accountOrder, (each) => each.id)} select={setViewedId} foldChart
            terminal={terminal} phone={phone} clock={clock} instances={store.instances} />}
          <AccountGroup label={engineName(engine.engine)} terminal={terminal}>
            {ordered(usageAccounts(engine), accountOrder, (each) => each.id).map((each) => <AccountRow key={each.id} engine={engine} account={each} board={board} state={state} checked={each.id === checked}
              terminal={terminal} clock={clock} reloadInstances={() => refreshInstances()} signIn={() => settings("connections")} />)}
          </AccountGroup>
          {state.failed.has(engine.base) && <div role="alert" className="text-[12px] text-danger">{mainFailedText(state, engine.base, t)}</div>}
          {refreshFailed && <div role="alert" className="text-[12px] text-danger">{t(museAuthFailed ? "usage.desk.museSignIn" : "usage.desk.refreshFailed")}</div>}
          {drag.failed && <OrderFailed retry={drag.retry} />}
        </div>
        <div className="flex shrink-0 items-center border-t border-hairline/50">
          <button type="button" data-all-usage="" onClick={() => settings("usage")}
            className="flex min-w-0 flex-1 items-center justify-between gap-3 self-stretch px-4 text-left text-[13px] text-ink hover:bg-raised-hover"
            style={{ minHeight: phone ? 48 : 40 }}>
            <span>{t("usage.chat.allUsage")}</span>
            {phone ? <ChevronRight size={16} aria-hidden="true" className="-mr-1 text-ink-secondary" />
              : <kbd className="usage-num rounded-[3px] border border-hairline px-1.5 py-0.5 font-sans text-[10.5px] leading-none text-ink-secondary">{shortcutKeys("usage").join(" ")}</kbd>}
          </button>
          {tight && <span className="flex shrink-0 border-l border-hairline/50 px-0.5">{buttons}</span>}
        </div>
      </div>
    </>,
    document.body,
  );
}
