import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { cn } from "@/lib/cn";
import { QUICK_FLOURISH_EASE, QUICK_FLOURISH_MS, QUICK_FLOURISH_SHEEN_MS, QUICK_POP_MS, QUICK_SPRING } from "@/lib/motion-character";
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

const BEVEL_OUTER = "M3.2 0.6 H8.8 L11.4 3.2 V8.8 L8.8 11.4 H3.2 L0.6 8.8 V3.2 Z";
const BEVEL_HOLLOW = "M3.5 1.15 H8.5 L10.85 3.5 V8.5 L8.5 10.85 H3.5 L1.15 8.5 V3.5 Z";
const BOLT_CUT = "M6.75 2.0 L3.4 6.55 H5.85 L5.2 10.0 L8.6 5.45 H6.15 Z";
const BOLT_PAUSED = "M6.65 2.75 L4.0 6.35 H5.85 L5.35 9.25 L8.0 5.65 H6.15 Z";

export function KeepGoingApexFlourish({
  onDone,
  compact = false,
}: {
  onDone: () => void;
  compact?: boolean;
}) {
  const rimRef = useRef<HTMLSpanElement>(null);
  const spinRef = useRef<HTMLSpanElement>(null);
  const sheenRef = useRef<HTMLSpanElement>(null);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  useLayoutEffect(() => {
    if (reducedMotion()) {
      doneRef.current();
      return;
    }
    const rim = rimRef.current;
    const spin = spinRef.current;
    const sheen = sheenRef.current;
    if (!rim?.animate || !spin?.animate || !sheen?.animate) {
      doneRef.current();
      return;
    }
    let alive = true;
    const anims = [
      rim.animate(
        [{ opacity: 0 }, { opacity: 1, offset: 0.16 }, { opacity: 0.92, offset: 0.72 }, { opacity: 0 }],
        { duration: QUICK_FLOURISH_MS, easing: QUICK_FLOURISH_EASE, fill: "forwards" },
      ),
      spin.animate(
        [{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }],
        { duration: QUICK_FLOURISH_MS, easing: QUICK_FLOURISH_EASE, fill: "forwards" },
      ),
      sheen.animate(
        [
          { transform: "translateX(-140%) skewX(-18deg)", opacity: 0 },
          { opacity: 0.75, offset: 0.4 },
          { transform: "translateX(240%) skewX(-18deg)", opacity: 0 },
        ],
        { duration: QUICK_FLOURISH_SHEEN_MS, easing: QUICK_FLOURISH_EASE, fill: "forwards" },
      ),
    ];
    void Promise.all(anims.map((anim) => anim.finished.catch(() => undefined))).then(() => {
      if (alive) doneRef.current();
    });
    return () => {
      alive = false;
      for (const anim of anims) anim.cancel();
    };
  }, []);

  return (
    <span
      aria-hidden="true"
      data-kgm-burst=""
      data-compact={compact || undefined}
      className="kgm-flourish"
      style={cssVars({ "--kg-accent": KEEP_GOING_ON_ACCENT })}
    >
      <span ref={rimRef} className="kgm-flourish-rim">
        <span ref={spinRef} className="kgm-flourish-spin" />
      </span>
      <span ref={sheenRef} className="kgm-flourish-sheen" />
    </span>
  );
}

// Solid badge when on (gray when off), hollow when paused; the bolt is cut out, so it shows the ground behind it.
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
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const mask = `kgm${uid}`;
  const grad = `kgmg${uid}`;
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
              <linearGradient id={grad} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--kg-ink)" />
                <stop offset="100%" stopColor="var(--kg-core)" />
              </linearGradient>
            </defs>
          )}
          <mask id={mask} maskUnits="userSpaceOnUse" x="0" y="0" width="12" height="12">
            <path d={BEVEL_OUTER} fill="#fff" />
            <path d={BOLT_CUT} fill="#000" />
          </mask>
          <path d={BEVEL_OUTER} fill={state === "on" ? `url(#${grad})` : "currentColor"} mask={`url(#${mask})`} />
        </>
      ) : (
        <>
          <path d={BEVEL_HOLLOW} fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
          <path d={BOLT_PAUSED} fill="currentColor" />
        </>
      )}
    </svg>
  );

  // the header button wears its own full-size flourish
  if (surface === "header" || !shouldPop) return svg;

  return (
    <span className="kgm-wrap" data-light={light || undefined} style={varStyle}>
      {svg}
      <KeepGoingApexFlourish key={burstKey} compact onDone={() => onBurstDone?.()} />
    </span>
  );
}
