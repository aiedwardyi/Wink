import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowRight } from "lucide-react";

import { cn } from "@/lib/cn";
import type { StartGlass } from "./use-start-glass";

/** The card a line leads to. The page's glass lands on top of the first one; a later one has only its words. */
export function StartStep({ glass, look, on, room, title, note, focus, children }: {
  glass?: StartGlass;
  /** slim: one small question, in the middle of its card. code: the picture leaves room for the code to scan. */
  look?: "slim" | "code";
  /** Not under the page, which has the glass meanwhile. */
  on: boolean;
  room: number;
  title: string;
  note?: string;
  /** Came by keyboard: its first button takes the focus. */
  focus?: boolean;
  children?: ReactNode;
}) {
  const card = useRef<HTMLElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const [glazed] = useState(() => Boolean(glass?.now()));
  useLayoutEffect(() => {
    if (!on) return;
    const stage = glass?.now();
    if (stage && strip.current) {
      stage.layer.removeAttribute("style");
      void stage.lend(strip.current, room);
    }
    card.current?.scrollIntoView({ block: "nearest", behavior: "instant" });
    if (focus) card.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [glass, room, on]);
  return (
    <section ref={card} data-start-step="" data-look={look} className="start-step" aria-label={title}>
      {glazed && <div ref={strip} className="start-strip" />}
      <div className="start-told">
        <h3>{title}</h3>
        {note && <p>{note}</p>}
        {children}
      </div>
    </section>
  );
}

export function StartButton({ quiet, busy, onClick, children }: { quiet?: boolean; busy?: boolean; onClick: () => void; children: ReactNode }) {
  return <button type="button" disabled={busy} className={cn("start-btn", quiet && "quiet")} onClick={onClick}>{children}</button>;
}

/** Two choices are buttons, more are tiles with their reason. */
export function StartPicks({ options, details, busy, onPick }: { options: readonly string[]; details?: readonly string[]; busy?: boolean; onPick: (option: string) => void }) {
  if (options.length < 3) return (
    <div className="start-btns">
      {options.map((option, index) => <StartButton key={option} quiet={index > 0} busy={busy} onClick={() => onPick(option)}>{option}</StartButton>)}
    </div>
  );
  return (
    <div className="start-tiles">
      {options.map((option, index) => (
        <button key={option} type="button" disabled={busy} onClick={() => onPick(option)}>
          <b>{option}</b>
          {details?.[index] && <span>{details[index]}</span>}
          <ArrowRight size={16} strokeWidth={2.2} aria-hidden />
        </button>
      ))}
    </div>
  );
}
