import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { cn } from "@/lib/cn";
import {
  QUICK_MAX_RING_A_MS,
  QUICK_MAX_RING_B_DELAY_MS,
  QUICK_MAX_RING_B_MS,
  QUICK_MAX_SPARK_MS,
  QUICK_MAX_SPARK_STAGGER_MS,
  QUICK_OUT_EASE,
  QUICK_POP_MS,
  QUICK_SPRING,
} from "@/lib/motion-character";
import { modelFamilyAccent } from "@/lib/model-chip";
import { reducedMotion } from "@/lib/phone-swipe";
import { LIGHT_SKIN_IDS, useSkin } from "@/lib/skins";
import type { Bot } from "@/state/store";
import "./KeepGoingMark.css";

export type KeepGoingMarkState = "on" | "paused";

// On is one red on every engine; Grok's gray would read as Off.
export const KEEP_GOING_ON_ACCENT = modelFamilyAccent("claudeAgent");
export type KeepGoingSurface = "header" | "sidebar" | "settings";

export function keepGoingMarkState(bot: Pick<Bot, "keepGoing">): KeepGoingMarkState | null {
  if (!bot.keepGoing) return null;
  return bot.keepGoing.paused ? "paused" : "on";
}

// Fires only when the same bot turns on, never on a bot switch or a first render.
export function useKeepGoingIgnite(botId: string, state: KeepGoingMarkState | null) {
  const prevRef = useRef<{ botId: string; state: KeepGoingMarkState | null }>({ botId, state });
  const [burstKey, setBurstKey] = useState(0);

  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = { botId, state };
    if (prev.botId !== botId || state !== "on") {
      setBurstKey(0);
      return;
    }
    if (prev.state !== "on" && !reducedMotion()) {
      setBurstKey((n) => n + 1);
    }
  }, [botId, state]);

  const clearBurst = useCallback(() => setBurstKey(0), []);
  return { burstKey, clearBurst };
}

type CssVars = CSSProperties & Record<`--${string}`, string | number | undefined>;
const cssVars = (style: CssVars): CSSProperties => style;

const TURBINE_LOOP = "M6 6 C5.0 4.35 4.25 3.75 3.25 3.75 a2.05 2.25 0 0 0 0 4.5 c1.0 0 1.75-0.6 2.75-2.25 s1.75-2.25 2.75-2.25 a2.05 2.25 0 0 1 0 4.5 c-1.0 0-1.75-0.6-2.75-2.25 Z";
const TURBINE_PAUSED_LEFT = "M4.75 4.4 C4.3 3.95 3.8 3.75 3.25 3.75 a2.05 2.25 0 0 0 0 4.5 c0.55 0 1.05-0.2 1.5-0.65";
const TURBINE_PAUSED_RIGHT = "M7.25 4.4 C7.7 3.95 8.2 3.75 8.75 3.75 a2.05 2.25 0 0 1 0 4.5 c-0.55 0-1.05-0.2-1.5-0.65";

const SURGE_SPARKS = [
  { dx: -19, dy: -16, bright: true },
  { dx: 0, dy: -24, bright: false },
  { dx: 20, dy: -15, bright: true },
  { dx: 24, dy: 2, bright: false },
  { dx: 17, dy: 18, bright: true },
  { dx: -2, dy: 23, bright: false },
  { dx: -18, dy: 17, bright: true },
  { dx: -24, dy: -2, bright: false },
] as const;

function KeepGoingSurgeBurst({ onDone }: { onDone: () => void }) {
  const ringARef = useRef<HTMLSpanElement>(null);
  const ringBRef = useRef<HTMLSpanElement>(null);
  const sparksRef = useRef<Array<HTMLSpanElement | null>>([]);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  useLayoutEffect(() => {
    if (reducedMotion()) {
      doneRef.current();
      return;
    }
    const ringA = ringARef.current;
    const ringB = ringBRef.current;
    if (!ringA?.animate || !ringB?.animate) {
      doneRef.current();
      return;
    }
    let alive = true;
    const anims: Animation[] = [
      ringA.animate(
        [{ transform: "scale(0.22)", opacity: 0 }, { opacity: 0.95, offset: 0.14 }, { transform: "scale(1.85)", opacity: 0 }],
        { duration: QUICK_MAX_RING_A_MS, easing: QUICK_OUT_EASE, fill: "forwards" },
      ),
      ringB.animate(
        [{ transform: "scale(0.2)", opacity: 0 }, { opacity: 0.72, offset: 0.18 }, { transform: "scale(2.15)", opacity: 0 }],
        { duration: QUICK_MAX_RING_B_MS, delay: QUICK_MAX_RING_B_DELAY_MS, easing: QUICK_OUT_EASE, fill: "forwards" },
      ),
    ];
    sparksRef.current.forEach((dot, idx) => {
      const spec = SURGE_SPARKS[idx];
      if (!dot?.animate || !spec) return;
      anims.push(
        dot.animate(
          [
            { transform: "translate(0, 0) scale(0.3)", opacity: 0 },
            { transform: `translate(${Math.round(spec.dx * 0.65)}px, ${Math.round(spec.dy * 0.65)}px) scale(1.25)`, opacity: 1, offset: 0.34 },
            { transform: `translate(${spec.dx}px, ${spec.dy}px) scale(0)`, opacity: 0 },
          ],
          { duration: QUICK_MAX_SPARK_MS, delay: idx * QUICK_MAX_SPARK_STAGGER_MS, easing: QUICK_OUT_EASE, fill: "forwards" },
        ),
      );
    });
    void Promise.all(anims.map((anim) => anim.finished.catch(() => undefined))).then(() => {
      if (alive) doneRef.current();
    });
    return () => {
      alive = false;
      for (const anim of anims) anim.cancel();
    };
  }, []);

  return (
    <span aria-hidden="true" data-kgm-burst="" className="kgm-surge-layer">
      <span ref={ringARef} className="kgm-surge-ring" />
      <span ref={ringBRef} className="kgm-surge-ring" />
      <span className="kgm-surge-sparks">
        {SURGE_SPARKS.map((spec, idx) => (
          <span
            key={idx}
            ref={(el) => { sparksRef.current[idx] = el; }}
            data-bright={spec.bright || undefined}
            className="kgm-surge-spark"
          />
        ))}
      </span>
    </span>
  );
}

// Full-bleed loop: glowing when on, gray when off, split into two open arcs when paused.
export function KeepGoingMark({
  state,
  size = 12,
  className,
  accent,
  surface = "settings",
  burstKey = 0,
  onBurstDone,
}: {
  state: KeepGoingMarkState | "off";
  size?: number;
  className?: string;
  /** Paused only; On ignores it. */
  accent?: string;
  surface?: KeepGoingSurface;
  burstKey?: number;
  onBurstDone?: () => void;
}) {
  const light = LIGHT_SKIN_IDS.has(useSkin());
  const grad = `kgmg${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const svgRef = useRef<SVGSVGElement>(null);

  const shouldPop = burstKey > 0 && state === "on";
  useLayoutEffect(() => {
    if (!shouldPop || reducedMotion()) return;
    const svg = svgRef.current;
    if (!svg?.animate) return;
    const anim = svg.animate(
      [
        { transform: "scale(0.68)", opacity: 0.65 },
        { transform: "scale(1.24)", opacity: 1, offset: 0.44 },
        { transform: "scale(0.95)", opacity: 1, offset: 0.76 },
        { transform: "scale(1)", opacity: 1 },
      ],
      { duration: QUICK_POP_MS, easing: QUICK_SPRING },
    );
    anim.finished?.catch(() => {});
    return () => anim.cancel();
  }, [shouldPop, burstKey]);

  const shownAccent = state === "on" ? KEEP_GOING_ON_ACCENT : accent;
  const varStyle = shownAccent ? cssVars({ "--kg-accent": shownAccent }) : undefined;

  const svg = (
    <svg
      ref={svgRef}
      width={size}
      height={size}
      viewBox="0 0 12 12"
      data-kgm-state={state}
      data-kgm-surface={surface}
      data-light={light || undefined}
      style={varStyle}
      className={cn("kgm-svg block shrink-0", className)}
      aria-hidden
    >
      {state !== "paused" ? (
        <>
          {state === "on" && (
            <defs>
              <linearGradient id={grad} x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="var(--kg-ink)" />
                <stop offset="50%" stopColor="var(--kg-core)" />
                <stop offset="100%" stopColor="var(--kg-ink)" />
              </linearGradient>
            </defs>
          )}
          <path
            d={TURBINE_LOOP}
            fill="none"
            stroke={state === "on" ? `url(#${grad})` : "currentColor"}
            strokeWidth={state === "on" ? "2" : "1.55"}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          {state === "on" && (
            <path
              d={TURBINE_LOOP}
              fill="none"
              stroke="#fff"
              strokeWidth="0.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              opacity={light ? 0.25 : 0.55}
            />
          )}
        </>
      ) : (
        <>
          <path d={TURBINE_PAUSED_LEFT} fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
          <path d={TURBINE_PAUSED_RIGHT} fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
        </>
      )}
    </svg>
  );

  if (!shouldPop) return svg;

  return (
    <span className="kgm-wrap" data-light={light || undefined} style={varStyle}>
      {svg}
      <KeepGoingSurgeBurst key={burstKey} onDone={() => onBurstDone?.()} />
    </span>
  );
}
