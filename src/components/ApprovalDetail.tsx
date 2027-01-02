import { useLayoutEffect, useRef } from "react";
import { cn } from "@/lib/cn";
import { activeLocale, localeTag, t } from "@/lib/i18n";
import { routineCardText } from "@/lib/routine-card";
import { markCut } from "@/lib/scroll-cut";
import type { OptionCardData } from "@/state/store";
import { countBlanks, LONG_BLANK } from "../../shared/blank-runs";

const amount = (count: number) => count.toLocaleString(localeTag(activeLocale()));

function BlankRun({ lines, spaces }: { lines: number; spaces: number }) {
  return (
    <span data-blank-run="" className="select-none rounded bg-warning/10 px-1 text-warning">
      {lines ? t("approval.blankLines", { count: amount(lines) }) : t("approval.blankSpaces", { count: amount(spaces) })}
      {lines > 0 && "\n"}
    </span>
  );
}

/** The text with every long run of blanks named, so nothing sits below or beside an empty stretch unseen. */
function namedBlanks(text: string) {
  return text.split(LONG_BLANK).map((part, i) => i % 2 === 0 ? part : <BlankRun key={i} {...countBlanks(part)} />);
}

/** The box that says what an approval asks for. Cards from before `full` draw their short line as they always did. */
export function ApprovalDetail({ card, label, className }: { card: OptionCardData; label: string; className: string }) {
  const box = useRef<HTMLPreElement>(null);
  const whole = card.full !== undefined;
  const cut = card.fullCut;
  const line = routineCardText(card, activeLocale(), t);
  const operation = card.routineRequest?.operation;
  const schedule = operation?.action === "create" ? operation.routine.schedule : operation?.action === "update" ? operation.changes.schedule : undefined;
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !whole) return;
    const watch = new ResizeObserver(() => markCut(el));
    watch.observe(el);
    markCut(el);
    return () => watch.disconnect();
  }, [whole, card.full]);
  return (<>
    <pre
      ref={box}
      tabIndex={0}
      aria-label={label}
      onScroll={whole ? (event) => markCut(event.currentTarget) : undefined}
      className={cn(className, "data-[cut]:[mask-image:linear-gradient(to_bottom,black_calc(100%-2.5rem),transparent)]")}
    >
      {card.full === undefined ? line : namedBlanks(card.full.slice(0, cut?.at ?? 0))}
      {card.fullHidden ? (
        <span data-hidden-chars="" className="my-2 block select-none border-y border-warning/40 py-1 text-warning">
          {t("approval.charsHidden", { count: amount(card.fullHidden) })}
          {cut?.lines ? <> <BlankRun lines={cut.lines} spaces={0} /></> : null}
          {cut?.spaces ? <> <BlankRun lines={0} spaces={cut.spaces} /></> : null}
        </span>
      ) : null}
      {card.full === undefined ? null : namedBlanks(card.full.slice(cut?.at ?? 0))}
    </pre>
    {schedule?.type === "github" && schedule.event !== "opened" && <div className="mt-2 text-[12px] text-ink-secondary">{t("bot.githubOwn")}</div>}
  </>);
}
