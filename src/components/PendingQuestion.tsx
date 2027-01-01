// A bot's open ask_user question, pinned above the composer. It arrives as
// the full card in the PendingApproval style and glows once; once the person
// types, attaches or the chat moves on it shrinks to one quote row that keeps
// its choices, and a tap on the row opens the card again. It arrives as the row
// when the box already holds a draft, a reply or attachments. Unlike an approval
// it never takes the composer over: the bot keeps working, and typing a reply
// answers it only when it has no choices. A sideways swipe hides the row here;
// the bot still waits, and a count on the composer brings it back.
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, X } from "lucide-react";
import type { Message } from "@/state/store";
import { ARRIVAL_GLOW_ANIMATION } from "@/lib/arrival-glow";
import { CARD_BUTTON } from "@/lib/button-style";
import { RECOMMENDED_CHIP } from "@/lib/chip-style";
import { choiceLabel } from "@/lib/choice-label";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import { EASE_SOFT, EASE_STANDARD, MOTION_LARGE_MS } from "@/lib/motion";
import { isPhone, lockAxis, reducedMotion, SWIPE_MOTION_MS, SWIPE_SPRING, swipeStep, type SwipeAxis } from "@/lib/phone-swipe";
import { markCut } from "@/lib/scroll-cut";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { useDockFold } from "./DockCard";
import { Fold } from "./Fold";
import { QUOTE_LABEL, QUOTE_TEXT } from "./ReplyQuote";

// Per question id, outside the store, so each chat's question stays as it was left.
const rowQuestions = new Set<string>();
const shrunkQuestions = new Set<string>();
const hiddenQuestions = new Set<string>();
const glowedQuestions = new Set<string>();
const watchers = new Set<() => void>();
function subscribe(notify: () => void) {
  watchers.add(notify);
  return () => { watchers.delete(notify); };
}
function mark(questions: Set<string>, id: string, value: boolean) {
  if (value) questions.add(id);
  else questions.delete(id);
  for (const notify of watchers) notify();
}
const useMarked = (questions: Set<string>, id: string) => useSyncExternalStore(subscribe, () => questions.has(id), () => false);
export const useQuestionHidden = (id: string) => useMarked(hiddenQuestions, id);

/** Shows a question as its row (or, with `folded` false, as the card) from now on; it never shrinks by itself after that. */
export function foldQuestion(id: string, folded = true) {
  shrunkQuestions.add(id);
  mark(rowQuestions, id, folded);
}

/** Brings a question back as its card, also one swiped away. */
export function openQuestion(id: string) {
  hiddenQuestions.delete(id);
  foldQuestion(id, false);
}

// the arrow pressed unmounts with its question, so the next question's row takes the focus
let stepFocus = 0;

const BADGE = "flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-accent px-1 text-[10px] font-semibold leading-none text-accent-ink";
const ARROW = "relative rounded p-0.5 text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent pointer-coarse:after:absolute pointer-coarse:after:-inset-2";
// the row and the card share these, so folding only tucks the body away
const FRAME = "rounded-2xl border border-accent/40 bg-card";
const FILL = "rounded-[15px] bg-control/40 px-4";
// 44px tall touch targets that split the gap between them, so a tap never lands on both
const CONTROL = "relative -mt-0.5 shrink-0 rounded-md p-1 text-ink-secondary hover:bg-control hover:text-ink pointer-coarse:after:absolute pointer-coarse:after:-inset-y-[11px]";
const CHIP = cn(CARD_BUTTON, "border border-ink-secondary bg-control text-[13px] text-ink hover:bg-raised-hover");
const ROW_CHIP = cn(CHIP, "relative shrink-0 whitespace-nowrap px-2.5 py-0.5 pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-2.5");
// a phone's choice spans the card, its number drawn so it reads and answers as the bot wrote it
const CHOICE_ROW = cn(CHIP, "relative block w-full min-w-0 px-9 py-[7px] text-center pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-[5px]");
// two short choices share the card's line while both fit it whole
const CHOICE_PAIR = cn(CHIP, "relative flex min-w-max flex-1 items-center justify-center gap-1.5 px-3.5 py-[7px] pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-[5px]");
const CHOICE_NUMBER = "absolute left-[7px] top-[8px] flex size-[18px] items-center justify-center rounded-full border border-hairline bg-card text-[11px] font-semibold leading-none tabular-nums text-ink-secondary before:content-[attr(data-choice-number)]";
// a click's detail counts the presses; Enter and Space give 0
const byKeyboard = (event: MouseEvent) => event.detail === 0;

/** What a question from someone in a group shows in place of the bot's name and the count. */
export interface QuestionHead {
  label: string;
  why: string;
  tile: ReactNode;
  title: ReactNode;
  icons: ReactNode[];
  /** The text is someone's words behind a quote bar, and `why` the question about them. */
  quote?: boolean;
  /** A quiet line under the text. */
  under?: string;
}

export const PendingQuestionPanel = memo(function PendingQuestionPanel({
  message,
  head,
  showDetails = false,
  askerName,
  count,
  index = count - 1,
  onStep,
  onJump,
  typed = "",
  attached = 0,
  replying = false,
  movedOn = false,
  onPick,
  onDismiss,
}: {
  message: Message;
  head?: QuestionHead;
  showDetails?: boolean;
  askerName: string;
  /** open questions in this chat */
  count: number;
  /** this question's place among them, oldest first */
  index?: number;
  /** shows the question `step` places away, folded as this one is */
  onStep?: (step: number, folded: boolean) => void;
  /** scrolls the chat to the message behind this question; absent when none is there */
  onJump?: () => void;
  /** the message box's text and attachment count: a change after arrival shrinks the card */
  typed?: string;
  attached?: number;
  replying?: boolean;
  /** the person sent a message, or the asker replied, after the question */
  movedOn?: boolean;
  onPick: (choice: string) => void;
  /** absent where only a choice may answer */
  onDismiss?: () => void;
}) {
  const { t } = useI18n();
  const drafting = Boolean(typed.trim()) || attached > 0 || replying;
  // read in render so a question arriving over a draft never paints as the card first
  const folded = useMarked(rowQuestions, message.id) || (drafting && !shrunkQuestions.has(message.id));
  const hidden = useMarked(hiddenQuestions, message.id);
  const [glowing, setGlowing] = useState(() => !glowedQuestions.has(message.id) && !reducedMotion());
  useEffect(() => { glowedQuestions.add(message.id); }, [message.id]);
  const draft = useRef({ typed, attached });
  useEffect(() => {
    const was = draft.current;
    draft.current = { typed, attached };
    if (shrunkQuestions.has(message.id) || !(drafting || movedOn || typed !== was.typed || attached > was.attached)) return;
    setGlowing(false);
    foldQuestion(message.id);
  }, [typed, attached, drafting, movedOn, message.id]);
  const touch = useRef<{ x: number; y: number; id: string } | null>(null);
  const slide = useRef<{ x: number; y: number; at: number; axis: SwipeAxis } | null>(null);
  const rowButton = useRef<HTMLButtonElement>(null);
  const foldButton = useRef<HTMLButtonElement>(null);
  const arrows = useRef<HTMLSpanElement>(null);
  const moveFocus = useRef(false);
  // the control you used unmounts, so focus follows to its counterpart
  useEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    (folded ? rowButton : foldButton).current?.focus();
  }, [folded]);
  useEffect(() => {
    const [previous, next] = arrows.current?.querySelectorAll("button") ?? [];
    if (stepFocus && previous && next) {
      const [toward, back] = stepFocus < 0 ? [previous, next] : [next, previous];
      (toward.disabled ? back : toward).focus();
    }
    stepFocus = 0;
  }, []);
  // a question that leaves mid-glow must not pulse again when it comes back;
  // focus follows only a key press, as a scripted move after a click inherits the ring of any earlier key press
  const phone = useIsPhone();
  const [tall, setTall] = useState(false);
  useLayoutEffect(() => { setTall(false); }, [phone, message.id, message.card?.subtitle, message.card?.options?.length, showDetails]);
  // a card folding stays tall until it is gone; it opens again at its usual height
  const [wasFolded, setWasFolded] = useState(folded);
  // "on" while a finger opens the card from its row; "drop" puts it away at once when the finger lets it back
  const [peek, setPeek] = useState<"off" | "on" | "drop">("off");
  if (folded !== wasFolded) {
    setWasFolded(folded);
    if (!folded) setTall(false);
    if (peek === "drop") setPeek("off");
  }
  const lifted = phone && tall;
  const region = useRef<HTMLDivElement | null>(null);
  useChoiceFocusAcrossWidth(phone, region);
  const grownFrom = useRef(0);
  const fold = (value: boolean, keyboard = false) => {
    setGlowing(false);
    moveFocus.current = keyboard;
    if (value) foldQuestion(message.id);
    else mark(rowQuestions, message.id, false);
  };
  // a pull up on the row opens the card under the finger: the row's fold gives way as the card's grows, as a tap's folds do on their own clock
  const peeked = useRef<{ p: number; travel: number } | null>(null);
  const settling = useRef<{ p: number; motions: Animation[] } | null>(null);
  // a settle back to the row stops where it is, telling the share of the card it still shows
  const stopSettle = (): number => {
    const was = settling.current;
    settling.current = null;
    if (!was) return 0;
    const back = was.motions[1]?.effect?.getComputedTiming().progress ?? 0;
    for (const motion of was.motions) {
      motion.finished.catch(() => undefined);
      motion.cancel();
    }
    return was.p * (1 - back);
  };
  const peekFolds = () => {
    const row = rowButton.current?.closest<HTMLElement>("[data-fold]");
    const open = region.current?.closest<HTMLElement>("[data-fold]");
    return row && open ? [row, open] as const : null;
  };
  const grow = (by: number | null): number => {
    stopSettle();
    const was = peeked.current;
    if (by === null) {
      peeked.current = null;
      const folds = peekFolds();
      if (!was || !folds) return 0;
      const [row, open] = folds;
      const back = { duration: SWIPE_MOTION_MS, easing: SWIPE_SPRING };
      row.style.gridTemplateRows = row.style.opacity = "";
      open.style.gridTemplateRows = "0fr";
      const motions = [row.animate?.({ gridTemplateRows: [`${1 - was.p}fr`, "1fr"], opacity: [rowFade(was.p), 1] }, back), open.animate?.({ gridTemplateRows: [`${was.p}fr`, "0fr"] }, back)];
      const done = () => {
        settling.current = null;
        clipFold(row, false);
        setPeek("drop");
      };
      if (!motions[0]) done();
      else {
        settling.current = { p: was.p, motions: motions.filter((motion) => motion !== undefined) };
        motions[0].onfinish = done;
      }
      return 0;
    }
    if (!was) flushSync(() => {
      setGlowing(false);
      setTall(false);
      setPeek("on");
    });
    const folds = peekFolds();
    if (!folds) return 0;
    const [row, open] = folds;
    let at = was;
    if (!at) {
      // a settle the finger caught leaves its sizes behind
      for (const fold of folds) fold.style.gridTemplateRows = fold.style.opacity = "";
      at = { p: 0, travel: open.offsetHeight - row.offsetHeight };
      if (at.travel <= 0) {
        flushSync(() => setPeek("drop"));
        return 0;
      }
      peeked.current = at;
    }
    at.p = Math.min(1, by / at.travel);
    row.style.gridTemplateRows = `${1 - at.p}fr`;
    row.style.opacity = String(rowFade(at.p));
    open.style.gridTemplateRows = `${at.p}fr`;
    for (const fold of folds) clipFold(fold, true);
    return at.travel;
  };
  // the swipe opens the card from where the finger left it: the row's fold-close (motion.css) runs on from its sizes, the card's on the same clock
  const land = () => {
    const was = peeked.current;
    const folds = peekFolds();
    peeked.current = null;
    setPeek("off");
    if (!was || !folds) return;
    const [row, open] = folds;
    row.style.gridTemplateRows = `${1 - was.p}fr`;
    row.style.opacity = String(rowFade(was.p));
    const free = (event: Event) => {
      if (event.target !== row) return;
      row.style.gridTemplateRows = row.style.opacity = "";
      clipFold(row, false);
      row.removeEventListener("animationend", free);
      row.removeEventListener("animationcancel", free);
    };
    row.addEventListener("animationend", free);
    row.addEventListener("animationcancel", free);
    open.style.gridTemplateRows = "";
    const motion = open.animate?.({ gridTemplateRows: [`${was.p}fr`, "1fr"] }, { duration: MOTION_LARGE_MS, easing: EASE_SOFT });
    if (motion) motion.onfinish = () => clipFold(open, false);
    else clipFold(open, false);
  };
  // a tap that opens the card while a pull settles back, or under a finger still pulling it, lands it from where it is, as a swipe does
  useLayoutEffect(() => {
    if (folded) return;
    if (settling.current) peeked.current = { p: stopSettle(), travel: 0 };
    if (peeked.current) land();
  }, [folded]);
  useDockFold(folded ? "row" : lifted ? "tall" : "card", (next) => {
    if (next === "card" && folded) land();
    if (next !== "tall") return fold(next === "row");
    if (showsAll(region.current)) return;
    grownFrom.current = region.current?.offsetHeight ?? 0;
    setTall(true);
  }, grow);
  const fitCard = useCallback((card: HTMLDivElement | null) => {
    region.current = card;
    return lifted ? fitTall(card, () => setTall(false)) : fitChoices(card);
    // a phone's rows and a desktop's pills are different lists, so crossing the breakpoint fits the new one
  }, [lifted, phone, showDetails]);
  // the card grows from where it was on the clock its swipe lands on (useSheetSwipe), so its top edge never moves back
  useLayoutEffect(() => {
    const card = region.current;
    const from = grownFrom.current;
    grownFrom.current = 0;
    if (!lifted || !card || !from || reducedMotion()) return;
    card.animate?.({ maxHeight: [`${from}px`, `${card.offsetHeight}px`] }, { duration: MOTION_LARGE_MS, easing: EASE_STANDARD });
  }, [lifted]);
  // a tall card folds from the height it shows, not from its whole question's, so its fold keeps the landing's clock
  useLayoutEffect(() => {
    const card = region.current;
    if (folded && lifted && card) card.style.height = `${card.offsetHeight}px`;
  }, [folded, lifted]);
  const hide = () => {
    setGlowing(false);
    mark(hiddenQuestions, message.id, true);
  };
  const step = (by: number) => {
    stepFocus = by;
    onStep?.(by, folded);
  };
  const card = message.card;
  if (!card || hidden) return null;
  const options = card.options ?? [];
  const lead = count > 1 ? (
    <span ref={arrows} className="-my-0.5 -ml-1 flex shrink-0 items-center gap-0.5">
      <button type="button" onClick={() => step(-1)} disabled={index <= 0} aria-label={t("ask.previousQuestion")} title={t("ask.previousQuestion")} className={ARROW}>
        <ChevronLeft size={14} aria-hidden="true" />
      </button>
      <span className={cn(BADGE, "tabular-nums")}>{index + 1}/{count}</span>
      <button type="button" onClick={() => step(1)} disabled={index >= count - 1} aria-label={t("ask.nextQuestion")} title={t("ask.nextQuestion")} className={ARROW}>
        <ChevronRight size={14} aria-hidden="true" />
      </button>
    </span>
  ) : head ? null : <span className={cn(BADGE, "-my-0.5")}>{count}</span>;
  const label = head?.label ?? t("ask.asks", { name: askerName });
  const controls = (open: boolean) => (
    <>
      <button
        type="button"
        ref={open ? foldButton : undefined}
        onClick={(event) => fold(open, byKeyboard(event))}
        aria-label={t(open ? "ask.foldQuestion" : "ask.expandQuestion")}
        aria-expanded={open}
        title={t(open ? "ask.foldQuestion" : "ask.expandQuestion")}
        className={cn(CONTROL, "pointer-coarse:after:-left-2 pointer-coarse:after:-right-1", !onDismiss && "-mr-1")}
      >
        {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronUp size={14} aria-hidden="true" />}
      </button>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label={t("chat.dismissQuestion")}
          title={t("chat.dismissQuestion")}
          className={cn(CONTROL, "-mr-1 pointer-coarse:after:-left-1 pointer-coarse:after:-right-3")}
        >
          <X size={14} aria-hidden="true" />
        </button>
      )}
    </>
  );
  return (
    <>
      {/* the gap sits inside each fold, as two folds crossing would hold two gaps at once */}
      {/* on a phone a swipe lands the card on the soft folds' clock (useDockFold) */}
      <Fold open={folded} soft={phone}>
        <div
          data-pending-question={message.id}
          data-question-row=""
          data-no-swipe=""
          className={cn("relative mb-2 touch-pan-y", FRAME)}
          onTouchStart={(event) => {
            const point = event.touches[0];
            slide.current = event.touches.length === 1 && point ? { x: point.clientX, y: point.clientY, at: event.timeStamp, axis: null } : null;
          }}
          onTouchMove={(event) => {
            const start = slide.current;
            const point = event.touches[0];
            if (!start || !point) return;
            start.axis ??= lockAxis(point.clientX - start.x, point.clientY - start.y);
            if (start.axis === "x") event.currentTarget.style.transform = `translateX(${point.clientX - start.x}px)`;
          }}
          onTouchEnd={(event) => {
            const start = slide.current;
            const end = event.changedTouches[0];
            slide.current = null;
            event.currentTarget.style.transform = "";
            if (!start || !end) return;
            const dx = end.clientX - start.x;
            if ((start.axis ?? lockAxis(dx, end.clientY - start.y)) !== "x") return;
            if (swipeStep(dx, dx / Math.max(1, event.timeStamp - start.at), event.currentTarget.offsetWidth)) hide();
          }}
          onTouchCancel={(event) => {
            slide.current = null;
            event.currentTarget.style.transform = "";
          }}
        >
          <div className={cn("flex min-w-0 items-center gap-2 py-1.5", FILL)}>
            {head?.tile}
            <div className={cn("min-w-0 flex-1", options.length && "min-w-[40%]")}>
              <div className="flex items-center gap-2">
                {lead}
                <button type="button" tabIndex={-1} onClick={() => fold(false)} className={cn(QUOTE_LABEL, "min-w-0 flex-1 text-left")}>{label}</button>
              </div>
              <button
                type="button"
                ref={rowButton}
                onClick={(event) => fold(false, byKeyboard(event))}
                aria-expanded={false}
                aria-label={`${t("ask.expandQuestion")}: ${card.subtitle}`}
                className="relative block w-full text-left"
              >
                <span className={QUOTE_TEXT}>{card.subtitle.trim().split(/\r?\n/, 1)[0]}</span>
              </button>
            </div>
            <RowChoices options={options} onPick={onPick} onOpen={(keyboard) => fold(false, keyboard)} />
            {controls(false)}
          </div>
        </div>
      </Fold>
      <Fold open={!folded || peek === "on"} instant={peek !== "off"} soft={phone} className={cn(lifted && "min-h-0")}>
        <div
          ref={fitCard}
          role="region"
          data-tall={lifted || undefined}
          aria-label={label}
          data-pending-question={message.id}
          onAnimationEnd={(event) => {
            if (event.target === event.currentTarget && event.animationName === ARRIVAL_GLOW_ANIMATION) setGlowing(false);
          }}
          onTouchStart={(event) => {
            touch.current = null;
            // on a phone the dock's drag folds the card (useDockFold), so only desktop folds here
            if (event.touches.length !== 1 || isPhone() || (event.target as Element).closest("button")) return;
            for (let el = event.target as Element | null; el && el !== event.currentTarget; el = el.parentElement) {
              if (el.scrollTop > 0) return;
            }
            const point = event.touches[0];
            touch.current = { x: point.clientX, y: point.clientY, id: message.id };
          }}
          onTouchEnd={(event) => {
            const start = touch.current;
            touch.current = null;
            const end = event.changedTouches[0];
            if (start?.id === message.id && end && end.clientY - start.y > 48 && Math.abs(end.clientX - start.x) < 24) fold(true);
          }}
          onTouchCancel={() => { touch.current = null; }}
          className={cn("relative mb-2 flex flex-col", lifted ? "max-h-[calc(100%-0.5rem)]" : "max-h-[30dvh]", FRAME, glowing && "arrival-glow")}
        >
          <div className={cn("flex min-h-0 py-3", FILL)}>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <div data-card-part={head && ""} className="flex shrink-0 items-center gap-2" aria-live="polite">
                {head?.title ?? <>{lead}<span className={cn(QUOTE_LABEL, "min-w-0 flex-1")}>{label}</span></>}
                {head ? <span className="flex items-center gap-2 self-start">{lead}{controls(true)}</span> : controls(true)}
              </div>
              {/* only a long question's text scrolls, so the card stays a third of the chat with its choices in sight */}
              <div tabIndex={0} data-question-body="" onScroll={(event) => markCut(event.currentTarget)} onClick={onJump && (() => { if (!window.getSelection()?.toString()) onJump(); })} onKeyDown={onJump && ((event) => {
                // Space scrolls a question that overflows, so only Enter jumps from there
                const body = event.currentTarget;
                const key = event.key === "Enter" || (event.key === " " && body.scrollHeight <= body.clientHeight);
                if (event.target === body && key && !window.getSelection()?.toString()) { event.preventDefault(); onJump(); }
              })} className={cn(onJump && "cursor-pointer", head ? "mt-3.5" : "mt-1.5", head?.quote && "border-l-2 border-accent/50 pl-2.5 [word-break:keep-all]", "min-h-[1lh] overflow-y-auto whitespace-pre-wrap break-words text-[13.5px] leading-relaxed text-ink data-[cut]:[mask-image:linear-gradient(to_bottom,black_60%,transparent)]", phone && "data-[cut]:[mask-image:linear-gradient(to_bottom,black_calc(100%_-_1lh),transparent)]")}>{card.subtitle}</div>
              {head?.under && <div data-card-part="" className="mt-1 shrink-0 break-words text-[12px] leading-relaxed text-ink-secondary [word-break:keep-all]">{head.under}</div>}
              {head && <div data-card-part="" className={cn("shrink-0 leading-relaxed", head.quote ? "mt-2.5 text-[13.5px] font-medium text-ink" : "mt-0.5 text-[12px] text-ink-secondary")}>{head.why}</div>}
              {phone || showDetails
                ? <ChoiceRows options={options} details={card.details} wrapDetails={showDetails} icons={head?.icons} onPick={onPick} className={cn(lifted && "max-h-[40dvh] overflow-y-auto")} />
                : <AskChoices options={options} icons={head?.icons} onPick={onPick} className={cn(lifted && "max-h-[40dvh] overflow-y-auto")} />}
            </div>
          </div>
        </div>
      </Fold>
    </>
  );
});

/** A question answered by typing stands at the head of the message box: the two are one card. */
export function BoxQuestion({ message, label, menu, movedOn, onArrive, onDismiss }: {
  message: Message;
  label: string;
  menu?: ReactNode;
  /** the chat went on after the question, or the box answers another message */
  movedOn: boolean;
  onArrive: () => void;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  const folded = useMarked(rowQuestions, message.id);
  useEffect(() => {
    if (movedOn && !shrunkQuestions.has(message.id)) foldQuestion(message.id);
  }, [movedOn, message.id]);
  useEffect(() => {
    if (glowedQuestions.has(message.id)) return;
    glowedQuestions.add(message.id);
    if (!reducedMotion()) onArrive();
  }, [message.id]);
  const [first, ...rest] = message.card!.subtitle.trim().split(/\r?\n/);
  const words = (
    <Fold open={!folded}>
      <div className="max-h-[30dvh] overflow-y-auto whitespace-pre-wrap break-words pb-2.5">
        <p className="text-[15px] font-semibold leading-snug text-ink">{first}</p>
        {rest.length > 0 && <p className={cn("mt-1 leading-snug", rest.length > 1 ? "text-[15px] text-ink" : "text-[13px] text-ink-secondary")}>{rest.join("\n")}</p>}
      </div>
    </Fold>
  );
  return (
    <div role="region" aria-label={label} aria-live="polite" data-box-question={message.id} className="mx-1 mb-1 border-b border-hairline">
      <div className="flex items-start gap-2 pt-1.5">
        {menu}
        <div className="min-w-0 flex-1">
          {folded && <p className="truncate pb-1.5 text-[13px] text-ink">{first}</p>}
          {!menu && words}
        </div>
        <button type="button" onClick={() => foldQuestion(message.id, !folded)} aria-expanded={!folded} aria-label={t(folded ? "ask.expandQuestion" : "ask.foldQuestion")} title={t(folded ? "ask.expandQuestion" : "ask.foldQuestion")} className={cn(CONTROL, "pointer-coarse:after:-left-2 pointer-coarse:after:-right-1")}>
          {folded ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
        </button>
        <button type="button" onClick={onDismiss} aria-label={t("chat.dismissQuestion")} title={t("chat.dismissQuestion")} className={cn(CONTROL, "-mr-1 pointer-coarse:after:-left-1 pointer-coarse:after:-right-3")}>
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      {menu && words}
    </div>
  );
}

// the row is gone once a third of the card shows, so the two never read as two copies of the question
const rowFade = (p: number) => Math.max(0, 1 - 3 * p);

/** A fold partway open shows only its share of its content. Its own box clips: its content's row gets that share again of the box. */
function clipFold(fold: HTMLElement, clip: boolean) {
  fold.style.overflow = clip ? "clip" : "";
}

// all of the card but its question text and choices, in px: border 2 + padding 24 + heading 20 + gaps 16
const CARD_REST = 62;
const LINE = 22;
const KEPT_LINES = 3;
// a phone's narrow card wraps a question over twice the lines, so it opens to twice the lines
const PHONE_LINES = 6;
const PHONE_KEPT_LINES = 5;
// the short page of styles.css, where the message box shares its height out by rows
const SHORT_PAGE = 600;

/** A card with nothing cut has no tall size to go to: it would rest there looking the same, deaf to the next swipe up. */
function showsAll(card: HTMLElement | null): boolean {
  const parts = [...card?.querySelectorAll<HTMLElement>("[data-question-body], [data-term-choices]") ?? []];
  return parts.some((part) => part.clientHeight > 0) && !card!.hasAttribute("data-tight") && parts.every((part) => part.scrollHeight - part.clientHeight <= 1);
}

/** CARD_REST for a card with a head of its own, whose sentence may wrap: border and padding, its parts and the gaps. */
function restOf(card: HTMLElement): number {
  const parts = [...card.querySelectorAll<HTMLElement>("[data-card-part]")];
  if (!parts.length) return CARD_REST;
  const gaps = (part: Element | null) => {
    const style = part && getComputedStyle(part);
    return style ? (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0) : 0;
  };
  return parts.reduce((sum, part) => sum + part.offsetHeight + gaps(part), 26 + gaps(card.querySelector("[data-question-body]")) + gaps(card.querySelector("[data-term-choices]")));
}

/** A cut question fades out at its foot, as a long user message does (USER_FOLD_CLASS), until it is scrolled to its end. */
/** The card's cap gives way so its choices always show under three lines of the question; when the composer has no more room to give, the question goes down to one line, and past that the choices scroll. */
function fitChoices(card: HTMLDivElement | null) {
  const body = card?.querySelector<HTMLElement>("[data-question-body]");
  const choices = card?.querySelector<HTMLElement>("[data-term-choices]");
  const answersOnly = Boolean(card?.querySelector("[data-card-part]"));
  if (!card || !body || typeof ResizeObserver === "undefined") return;
  let pane = card.closest<HTMLElement>("[data-composer-tray]") ?? card.parentElement;
  // a dragged card's tray shows its overflow (motion.css), so the tray counts by name too
  while (pane && !pane.matches("[data-composer-tray]") && !/auto|scroll/.test(getComputedStyle(pane).overflowY)) pane = pane.parentElement;
  // a fit lays the card out five times over, so one that would read the same again is left out
  const given = () => [window.innerWidth, window.innerHeight, getComputedStyle(body).lineHeight, card.offsetWidth, restOf(card), body.offsetHeight, body.scrollHeight, choices?.offsetHeight, choices?.scrollHeight, pane && Math.round(overflowAtRest(card, pane) - card.offsetHeight)].join();
  let fitted = "";
  const fit = () => {
    if (fitted && given() === fitted) return;
    size();
    fitted = given();
  };
  const size = () => {
    const phone = isPhone();
    // the tray's own cap (30dvh on a phone) is below what three lines and the choices need, and would read as no room
    if (choices && pane) pane.style.maxHeight = phone ? "none" : "";
    // the last fit's snap would be read back as the window's own height
    body.style.maxHeight = "";
    card.removeAttribute("data-tight");
    if (choices) {
      // the last fit's min-height would be read back as the text's own height
      body.style.minHeight = "";
      choices.style.maxHeight = choices.style.overflowY = "";
      choices.removeAttribute("data-plain");
    }
    const line = parseFloat(getComputedStyle(body).lineHeight) || LINE;
    if (choices) {
      const rest = restOf(card);
      const kept = Math.min(body.scrollHeight, KEPT_LINES * line);
      let tall = choices.offsetHeight;
      // the squeeze below takes a phone's extra lines back first, down to the three kept
      const opened = phone ? Math.max(kept, Math.min(body.scrollHeight, PHONE_LINES * line)) : kept;
      body.style.minHeight = `${kept}px`;
      card.style.maxHeight = `max(30dvh, ${tall + rest + opened}px)`;
      const over = pane ? overflowAtRest(card, pane) : 0;
      if (over > 0) {
        // other content in the pane can overflow it too: the card keeps its heading, a line of the question and a line of choices
        const least = window.innerHeight < SHORT_PAGE ? (choices.firstElementChild?.getBoundingClientRect().bottom ?? 0) - choices.getBoundingClientRect().top : 0;
        if (least && card.offsetHeight - over < rest + line + least) {
          // less than one line and one choice: the question's words go (styles.css) and the choices scroll under the name
          card.setAttribute("data-tight", "");
          body.style.minHeight = "";
          const name = body.previousElementSibling instanceof HTMLElement ? body.previousElementSibling.offsetHeight : 0;
          const left = Math.max(name + line + 2, card.offsetHeight - overflowAtRest(card, pane!));
          card.style.maxHeight = `${left}px`;
          choices.style.maxHeight = `${left - name - 2}px`;
          choices.style.overflowY = "auto";
          markCut(choices);
          return;
        }
        const room = Math.max(rest + 2 * line, card.offsetHeight - over);
        card.style.maxHeight = `${room}px`;
        if (phone) {
          // a phone's question keeps five whole lines, at most half the card, and its choices scroll under them; a card only a choice answers keeps those in sight first
          const lines = Math.max(line, Math.floor(Math.min(opened, PHONE_KEPT_LINES * line, answersOnly ? room - rest - tall : (room - rest) / 2, room - rest - least) / line) * line);
          body.style.minHeight = `${lines}px`;
          if (tall + rest + lines > room) {
            choices.style.maxHeight = `${room - rest - lines}px`;
            choices.style.overflowY = "auto";
          }
        } else {
          // pills that would scroll keep the bot's own words in place of the wider chip, as they read before it
          if (tall + rest + line > room) {
            choices.setAttribute("data-plain", "");
            tall = choices.offsetHeight;
          }
          // the question gives lines back, down to one, while that keeps every choice in sight
          if (tall + rest + line <= room || room - rest - kept < line) body.style.minHeight = "";
          if (tall + rest + line > room) {
            choices.style.maxHeight = `${Math.max(line, room - rest - kept)}px`;
            choices.style.overflowY = "auto";
          }
        }
      }
    }
    // a cut question on a phone ends on a whole line, never half of one; a desktop card keeps its 30dvh window
    // not its rect: the card still scales up as it pops in
    const shown = body.offsetHeight;
    const whole = Math.floor(shown / line + 0.02) * line;
    if (phone && body.scrollHeight > shown + 1 && whole >= line && whole < shown) body.style.maxHeight = `${whole}px`;
    if (choices) markCut(choices);
    markCut(body);
  };
  fit();
  const watch = new ResizeObserver(fit);
  watch.observe(body);
  if (choices) watch.observe(choices);
  const fold = card.closest("[data-fold]");
  // the card's own glow ends here too, and a fit mid-drag would read the dragged tray as room
  const landed = (event: Event) => {
    if (event.target === fold && fold?.getAttribute("data-fold") !== "closing") fit();
  };
  window.addEventListener("resize", fit);
  fold?.addEventListener("animationend", landed);
  // a fit while the card moved skipped the squeeze, so it fits again once the card is at rest
  const dock = card.closest("[data-dock-card]");
  const rest = new MutationObserver(() => {
    if (!dock?.hasAttribute("data-sheet-moving")) fit();
  });
  if (dock) rest.observe(dock, { attributes: true, attributeFilter: ["data-sheet-moving"] });
  // the text and the pictures under the card take from its room
  const squeezed = new ResizeObserver(() => {
    if (fold?.getAttribute("data-fold") === "open" && !dock?.hasAttribute("data-sheet-moving")) fit();
  });
  if (pane) squeezed.observe(pane);
  return () => {
    watch.disconnect();
    rest.disconnect();
    squeezed.disconnect();
    window.removeEventListener("resize", fit);
    fold?.removeEventListener("animationend", landed);
    if (choices && pane) pane.style.maxHeight = "";
  };
}

/** A tall card takes the room the composer's column gives it while its choices keep their own cap. */
function fitTall(card: HTMLDivElement | null, refit: () => void) {
  const body = card?.querySelector<HTMLElement>("[data-question-body]");
  const choices = card?.querySelector<HTMLElement>("[data-term-choices]");
  if (!card || !body) return;
  // fitChoices' sizes would hold the card at its old height
  card.removeAttribute("data-tight");
  card.style.maxHeight = body.style.maxHeight = body.style.minHeight = "";
  if (choices) {
    choices.style.maxHeight = choices.style.overflowY = "";
    choices.removeAttribute("data-plain");
  }
  const dock = card.closest<HTMLElement>("[data-dock-card]");
  const tray = dock?.parentElement;
  // Only the space outside the moving dock and the choices can change the fit during a lift.
  const outside = () => tray && dock ? tray.offsetHeight - dock.offsetHeight : 0;
  const before = outside();
  const rows = choices?.offsetHeight;
  const cut = () => {
    if (choices?.offsetHeight !== rows || Math.abs(outside() - before) > 1) return refit();
    markCut(body);
    if (choices) markCut(choices);
  };
  cut();
  const watch = new ResizeObserver(cut);
  watch.observe(body);
  if (choices) watch.observe(choices);
  if (tray) watch.observe(tray);
  // A new viewport can fit the whole question at normal height, where a pull up must still move it.
  const { innerWidth, innerHeight } = window;
  const resize = () => {
    if (window.innerWidth !== innerWidth || window.innerHeight !== innerHeight) refit();
  };
  window.addEventListener("resize", resize);
  return () => {
    window.removeEventListener("resize", resize);
    watch.disconnect();
    card.style.height = "";
  };
}

/** How far the pane overflows once the card is at rest: the folds landed, the finger's offset gone, the tray at the room the composer's column gives it. Read off the live layout, a swipe's landing would open the card unsqueezed and squeeze it at rest. */
function overflowAtRest(card: HTMLElement, pane: HTMLElement): number {
  const style = getComputedStyle(card);
  const block = card.offsetHeight + (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0);
  let landing = 0;
  for (const fold of card.closest("[data-fold]")?.parentElement?.querySelectorAll<HTMLElement>(":scope > [data-fold]") ?? []) {
    const state = fold.getAttribute("data-fold");
    if (state === "opening" && fold.contains(card)) landing += block - fold.offsetHeight;
    // a row beside the card is on its way out, on its fold's clock or under a finger opening the card (useDockFold)
    else if (state === "closing" || !fold.contains(card)) landing -= fold.offsetHeight;
  }
  // a dock dragged down overflows the tray by its own offset, which is no lack of room
  const dock = card.closest<HTMLElement>("[data-dock-card]");
  const dragged = dock ? Math.max(0, parseFloat(getComputedStyle(dock).translate?.split(" ")[1] ?? "") || 0) : 0;
  const column = pane.parentElement;
  const room = Math.min(parseFloat(getComputedStyle(pane).maxHeight) || Infinity, column ? (parseFloat(getComputedStyle(column).maxHeight) || Infinity) - (column.offsetHeight - pane.offsetHeight) : Infinity);
  return pane.scrollHeight - dragged + landing - (Number.isFinite(room) ? room : pane.clientHeight);
}

/** The row's choices on one line, all or none: when any has no room, a count button stands in and the question takes the line. */
function RowChoices({ options, onPick, onOpen }: { options: string[]; onPick: (choice: string) => void; onOpen: (keyboard: boolean) => void }) {
  const { t } = useI18n();
  const list = useRef<HTMLSpanElement>(null);
  const count = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const chips = list.current;
    const row = chips?.parentElement;
    if (!chips || !row) return;
    const fit = () => {
      chips.hidden = false;
      if (count.current) count.current.hidden = true;
      chips.hidden = chips.scrollWidth > chips.clientWidth;
      if (count.current) count.current.hidden = !chips.hidden;
    };
    let width = row.clientWidth;
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(() => {
      if (row.clientWidth === width) return;
      width = row.clientWidth;
      fit();
    });
    watch.observe(row);
    return () => watch.disconnect();
  }, [options]);
  if (!options.length) return null;
  return (
    <>
    {/* This list clips, so its keyboard ring is drawn inside; the "!" beats the unlayered base ring. */}
    <span ref={list} data-row-choices="" className="flex min-w-0 items-center gap-1 overflow-hidden">
      {options.map((choice) => (
        <button key={choice} type="button" data-row-choice="" onClick={() => onPick(choice)} className={cn(ROW_CHIP, "focus-visible:-outline-offset-2!")}>
          {choiceLabel(choice).text}
        </button>
      ))}
    </span>
    <button ref={count} type="button" hidden data-row-count="" onClick={(event) => onOpen(byKeyboard(event))} className={cn(ROW_CHIP, "shrink-0")}>
      {options.length === 1 ? t("ask.choiceOne") : t("ask.choiceCount", { count: options.length })}
    </button>
    </>
  );
}

/** A hidden question's count on the composer's edge: a tap brings its row back. */
export function HiddenQuestionDot({ id, count }: { id: string; count: number }) {
  const { t } = useI18n();
  const hidden = useMarked(hiddenQuestions, id);
  if (!hidden) return null;
  return (
    <button
      type="button"
      data-hidden-question={id}
      onClick={() => mark(hiddenQuestions, id, false)}
      aria-label={t("ask.showQuestion")}
      title={t("ask.showQuestion")}
      className={cn(BADGE, "absolute -left-0.5 -top-0.5 z-10 pointer-coarse:after:absolute pointer-coarse:after:-inset-3.5")}
    >
      {count}
    </button>
  );
}

// crossing the phone width swaps the pills for rows, so the choice in focus takes it back once the new list is in
export function useChoiceFocusAcrossWidth(phone: boolean, region: RefObject<HTMLElement | null>) {
  const [wasPhone, setWasPhone] = useState(phone);
  const refocus = useRef(-1);
  if (phone !== wasPhone) {
    setWasPhone(phone);
    const focused = document.activeElement;
    refocus.current = focused?.parentElement?.matches("[data-ask-choices]") && region.current?.contains(focused) ? [...focused.parentElement.children].indexOf(focused) : -1;
  }
  useLayoutEffect(() => {
    const at = refocus.current;
    refocus.current = -1;
    if (at >= 0) region.current?.querySelectorAll<HTMLElement>("[data-ask-choices] > button")[at]?.focus();
  }, [phone, region]);
}

/** A phone card's choices as numbered rows across the card, each with the one-line detail the bot sent for it. */
export function ChoiceRows({ options, details, wrapDetails, icons, onPick, className }: { options: string[]; details?: string[]; wrapDetails?: boolean; icons?: ReactNode[]; onPick: (choice: string) => void; className?: string }) {
  const { t } = useI18n();
  if (!options.length) return null;
  const pair = Boolean(icons) && options.length === 2;
  // on touch the list's foot holds the last row's 5px target, which would otherwise read as a cut list and fade it
  return (
    <div data-term-choices data-ask-choices data-choice-rows="" onScroll={(event) => markCut(event.currentTarget)} className={cn("mt-2 shrink-0 gap-1.5", pair ? "flex flex-wrap" : "grid grid-cols-1", "border-t border-hairline/60 pt-2 pointer-coarse:gap-y-2.5 pointer-coarse:pb-[5px] data-[cut]:[mask-image:linear-gradient(to_bottom,black_75%,transparent)]", className)}>
      {options.map((choice, index) => {
        const { text, recommended } = choiceLabel(choice);
        const detail = details?.[index]?.trim();
        return (
          <button key={choice} type="button" onClick={() => onPick(choice)} className={pair ? CHOICE_PAIR : CHOICE_ROW}>
            {icons ? <span aria-hidden="true" className={cn("text-ink-secondary", !pair && "absolute left-3 top-1/2 -translate-y-1/2")}>{icons[index]}</span> : <span aria-hidden="true" data-choice-number={index + 1} className={CHOICE_NUMBER} />}
            <span data-choice-label="" className="flex flex-wrap items-center justify-center gap-x-2 gap-y-0.5">
              <span className="min-w-0 break-words font-medium leading-5">{text}</span>
              {recommended && <span className={RECOMMENDED_CHIP}>{t("ask.recommended")}</span>}
            </span>
            {detail && <span title={detail} className={cn("block text-[12px] leading-4 text-[color-mix(in_srgb,var(--color-ink-secondary)_85%,var(--color-ink))]", wrapDetails ? "whitespace-normal break-words [word-break:keep-all]" : "truncate")}>{detail}</span>}
          </button>
        );
      })}
    </div>
  );
}

export function AskChoices({ options, icons, onPick, className }: { options: string[]; icons?: ReactNode[]; onPick: (choice: string) => void; className?: string }) {
  const { t } = useI18n();
  if (!options.length) return null;
  // 34px pills on phone too, their 44px touch targets splitting the gap between rows
  return (
    <div data-term-choices data-ask-choices className={cn("group/choices mt-2.5 flex shrink-0 flex-wrap gap-2 pointer-coarse:gap-y-2.5", className)}>
      {options.map((choice, index) => {
        const { text, recommended } = choiceLabel(choice);
        return (
          <button
            key={choice}
            type="button"
            onClick={() => onPick(choice)}
            className={cn(CHIP, icons && "flex items-center gap-1.5", "relative min-w-12 max-w-full break-words px-3.5 py-1.5 text-center leading-5 pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-[5px]")}
          >
            {icons && <span aria-hidden="true" className="-ml-0.5 shrink-0 text-ink-secondary">{icons[index]}</span>}
            {recommended ? (
              <>
                <span data-choice={choice} className="hidden before:content-[attr(data-choice)] group-data-[plain]/choices:inline" />
                <span className="group-data-[plain]/choices:hidden">{text}</span>
                <span className={cn(RECOMMENDED_CHIP, "ml-2 group-data-[plain]/choices:hidden")}>{t("ask.recommended")}</span>
              </>
            ) : text}
          </button>
        );
      })}
    </div>
  );
}
