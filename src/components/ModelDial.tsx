import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type Ref } from "react";
import { ArrowDown, ArrowUp, Lock, Square } from "lucide-react";
import dialWave from "@/assets/astra-dial.webp";
import darkDialWave from "@/assets/astra-dark-dial.webp";
import dialTall from "@/assets/astra-dial-tall.webp";
import darkDialTall from "@/assets/astra-dark-dial-tall.webp";
import { startScene, type SceneHost } from "@/scenes/scene-host";
import { useWaveReady } from "./use-wave-ready";
import type { ModelSelection } from "@/state/store";
import { pickerEfforts, pickerModels, selectPickerEffort, selectPickerModel, type PickerRow } from "@/lib/cross-model-picker";
import { effortHeat } from "@/lib/effort-heat";
import { DIAL_DIGITS, dialFind, dialPrice, dialRated, dialRunCost, dialScore, dialScoreNote, dialShift, dialSource, dialStep, dialTier, measuredScore, type DialStat } from "@/lib/model-dial";
import { formatUsd, pickerPrice, runsFree } from "@/lib/model-index";
import { MODEL_INDEX_AS_OF } from "../../shared/model-index-data.ts";
import { needsPaidPlan } from "../../shared/model-selection.ts";
import { besideLab, engineBadgeText, modelEffortLabel, modelFamilyAccent } from "@/lib/model-chip";
import { PHONE_QUERY, hapticTick, reducedMotion } from "@/lib/phone-swipe";
import { useDialTouch } from "@/lib/use-dial-touch";
import { useI18n } from "@/lib/i18n";
import { ProviderMark, brandColor } from "./ProviderIcons";
import { EngineSetup, EngineSignIn, engineBadge } from "./EngineSetup";
import { shortcutKeys } from "@/lib/shortcuts";
import "./ModelDial.css";

const DIAL_QUERY = "(pointer: fine)";
const PHONE_DIAL_QUERY = `${PHONE_QUERY} and (pointer: coarse)`;
// At 800px the desktop face is down to the phone dial's size (dialFrame), so narrower mouse windows take the phone layout.
const NARROW_DIAL_QUERY = "(max-width: 800px) and (pointer: fine)";
const FADE = [1, 0.55, 0.22];
const PHONE_FADE = [1, 0.38];
// Card spacing in the phone layout; ModelDial.css uses the same 66px.
const PHONE_PITCH = 66;
// The phone layout's shortest stage; taller or wider screens grow the stage to their edges.
const PHONE_MIN: [number, number] = [390, 800];
// A mouse window's phone layout stops growing sideways here, so cards never stretch.
const MOUSE_ROOM = 480;
// Landing on max buzzes twice, the second longer.
const MAX_BUZZ = [10, 40, 30];
// Overdrive's outer arc: a segment every 12 deg, minus three under the effort label and one under the max pointer.
const RING = Array.from({ length: 30 }, (_, k) => 270 + k * 12).filter((a) => Math.abs(a - 450) > 12 && a !== 366);

const wrap = (n: number, size: number) => ((n % size) + size) % size;
const shortest = (delta: number, size: number) => wrap(delta + Math.floor(size / 2), size) - Math.floor(size / 2);
const point = (r: number, deg: number) => [240 + r * Math.cos(deg * Math.PI / 180), 240 + r * Math.sin(deg * Math.PI / 180)].map((v) => +v.toFixed(2));
const flip = (el: HTMLElement | null, key: string) => { if (el) el.dataset[key] = el.dataset[key] === "1" ? "0" : "1"; };

function sector(r0: number, r1: number, a0: number, a1: number) {
  const large = a1 - a0 > 180 ? 1 : 0;
  const [x0, y0] = point(r1, a0);
  const [x1, y1] = point(r1, a1);
  const [x2, y2] = point(r0, a1);
  const [x3, y3] = point(r0, a0);
  return `M${x0} ${y0}A${r1} ${r1} 0 ${large} 1 ${x1} ${y1}L${x2} ${y2}A${r0} ${r0} 0 ${large} 0 ${x3} ${y3}Z`;
}

const SQUIGGLE = Array.from({ length: 24 }, (_, k) => ` Q${k * 10 + 6} ${5 + (k % 2 ? 1 : -1) * [4.2, 3.2, 4.6, 3.6][k % 4]!} ${k * 10 + 11} 5`).join("");

const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), hi);

// Desktop geometry in stage px for the 1440x900 composition. Zoom stops at 12/13.5, where the 12px floor meets the 13.5px bar text;
// smaller windows narrow the frame, then shrink the face (fs) down to the phone dial's .625. Under a 614px frame the height wins
// and the whole composition scales: header 132, .625 face 300, gap 24, stats and footer 158.
function dialFrame(width: number, height: number) {
  const zoom = Math.min(Math.max(12 / 13.5, Math.min(width / 1440, height / 900)), height / 614);
  const [w, h] = [Math.min(width / zoom, 1440), Math.min(height / zoom, 900)];
  const m = clamp((w - 980) / 2, 24, 96);
  const head = clamp(44 - (900 - h) / 4, 20, 44);
  const stats = h - 134 - clamp((h - 780) / 4 + 24, 24, 54);
  // Today's 400/712 spacing keeps the next card above the wheel's fade into the stats row; the header takes 112px.
  const cyMax = Math.min(400, stats - 312);
  // Face half + spoke radius; the rest is card 340, rail gap 24 and rail 58. Cards need a 280px spoke to clear each other.
  const room = w - 2 * m - 422;
  const fsW = room >= 482 ? (room - 78) / 480 : (room - 280) / 240;
  const fs = clamp(Math.min(fsW, (cyMax - head - 112) / 240), 0.625, 1);
  const R = Math.max(280, 240 * fs + 78);
  return { zoom, w, h, m, head, stats, fs, R, cx: Math.max(m, (w - 240 * fs - R - 422) / 2) + 240 * fs, cy: Math.max(head + 112 + 240 * fs, cyMax) };
}

function useMatch(media: string, enabled: boolean): boolean {
  const [fits, setFits] = useState(() => enabled && (globalThis.window?.matchMedia?.(media).matches ?? false));
  useEffect(() => {
    const query = enabled ? window.matchMedia?.(media) : undefined;
    if (!query) return setFits(false);
    const change = () => setFits(query.matches);
    change();
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, [media, enabled]);
  return fits;
}

export const useModelDialFits = (enabled: boolean) => useMatch(`${DIAL_QUERY}, ${PHONE_DIAL_QUERY}`, enabled);

const fontWarm = new WeakMap<FontFaceSet, { claims: Set<symbol>; cancel?: () => void; done?: boolean }>();

// The first open otherwise fetches the mono font mid-layout; desktop loads it once per page at idle instead.
export function useDialFontWarm(enabled: boolean, open: boolean) {
  const desktop = useMatch(DIAL_QUERY, enabled);
  useEffect(() => {
    const fonts = globalThis.document?.fonts;
    if (!desktop || !fonts?.load) return;
    const warm = fontWarm.get(fonts) ?? { claims: new Set<symbol>() };
    fontWarm.set(fonts, warm);
    if (open) warm.done = true;
    if (warm.done) return warm.cancel?.();
    const claim = Symbol();
    warm.claims.add(claim);
    if (!warm.cancel) {
      let idle = 0;
      const run = () => {
        warm.cancel = undefined;
        if (warm.done || !window.matchMedia(DIAL_QUERY).matches || document.querySelector("[data-model-picker-content]")) return;
        warm.done = true;
        for (const weight of [400, 500, 600]) fonts.load(`${weight} 11px "JetBrains Mono"`).catch(() => undefined);
      };
      const timer = window.setTimeout(() => {
        if (window.requestIdleCallback) idle = window.requestIdleCallback(run, { timeout: 3000 });
        else run();
      }, 2000);
      warm.cancel = () => {
        clearTimeout(timer);
        if (idle) window.cancelIdleCallback(idle);
        warm.cancel = undefined;
      };
    }
    return () => {
      warm.claims.delete(claim);
      if (!warm.claims.size) warm.cancel?.();
    };
  }, [desktop, open]);
}

const faceWarm = { done: false };

// A face's first open pays its first style, layout and code warm-up (about twice a later open); desktop pays it once per page at idle,
// on a hidden face the picker mounts for one frame. True while that face should be mounted. `now` does not wait for idle: a graphics card stands
// still for half a second at its first dial, which nobody sees while the start page is still opening.
export function useDialWarm(enabled: boolean, open: boolean, surface: ModelDialProps["surface"], now = false): boolean {
  const desktop = useMatch(DIAL_QUERY, enabled);
  const [warm, setWarm] = useState(false);
  useEffect(() => {
    if (open) faceWarm.done = true;
    if (!desktop || open || faceWarm.done || !window.requestIdleCallback) return;
    let idle = 0;
    const mount = () => {
      if (faceWarm.done || document.querySelector("[data-model-picker-content]")) return;
      faceWarm.done = true;
      // Hidden CSS backgrounds fetch without decoding. Warm the cache without retaining the image.
      if (surface === "silk" || surface === "astra-dark") {
        const still = new Image();
        const tall = window.matchMedia("(max-aspect-ratio: 135/152)").matches;
        still.src = surface === "silk" ? (tall ? dialTall : dialWave) : (tall ? darkDialTall : darkDialWave);
        still.decode().catch(() => undefined);
      }
      setWarm(true);
    };
    if (now) return mount();
    const timer = window.setTimeout(() => {
      idle = window.requestIdleCallback(mount, { timeout: 3000 });
    }, 2000);
    return () => {
      clearTimeout(timer);
      if (idle) window.cancelIdleCallback(idle);
    };
  }, [desktop, open, surface, now]);
  useEffect(() => {
    if (!warm) return;
    let left = now ? 4 : 1;
    let frame = 0;
    const next = () => { frame = requestAnimationFrame(() => --left ? next() : setWarm(false)); };
    next();
    return () => cancelAnimationFrame(frame);
  }, [warm]);
  return warm && !open;
}

export type ModelDialHandle = { key: (event: ReactKeyboardEvent) => boolean };

function DialWave({ surface, open }: { surface: "silk" | "astra-dark"; open: boolean }) {
  const layer = useRef<HTMLDivElement>(null);
  const ready = useWaveReady(open);
  useEffect(() => {
    const el = layer.current;
    if (!el || !open || !ready) return;
    let live = true;
    let host: SceneHost | undefined;
    void import("@/scenes/astra-wave").then(({ default: wave }) => {
      if (!live) return;
      host = startScene(el, wave);
      host.emit({ name: "loop" });
    });
    return () => {
      live = false;
      host?.stop();
    };
  }, [ready, open]);
  return <div ref={layer} data-dial-wave={surface} aria-hidden />;
}

type ModelDialProps = {
  open?: boolean;
  surface: "silk" | "atelier" | "sage" | "astra-dark" | undefined;
  rows: PickerRow[];
  current: ModelSelection;
  draft: ModelSelection;
  canCommit: (selection: ModelSelection) => boolean;
  onDraft: (next: ModelSelection) => void;
  onSave: (next?: ModelSelection, fromKeyboard?: boolean, closeDelay?: number) => boolean;
  handle: Ref<ModelDialHandle | null>;
  stageRef: Ref<HTMLDivElement>;
  bindingsId: string;
};

function Odometer({ value, int, dec }: { value: number | undefined; int: number; dec: number }) {
  const { t } = useI18n();
  const digits = value == null ? "" : value.toFixed(dec).replace(".", "").padStart(int + dec, " ");
  const strip = (k: number) => (
    <span key={k} className="dg">
      <span className="strip" style={{ "--d": digits[k] === " " || !digits[k] ? 10 : digits[k] } as CSSProperties}>
        {[..."0123456789"].map((d) => <i key={d}>{d}</i>)}<i />
      </span>
    </span>
  );
  return (
    <span className="dial-odo" data-none={value == null || undefined}>
      <span className="sr-only">{value == null ? t("engines.unavailable") : value.toFixed(dec)}</span>
      <span className="cells" aria-hidden>
        {Array.from({ length: int }, (_, k) => strip(k))}
        {dec > 0 && <><span>.</span>{Array.from({ length: dec }, (_, k) => strip(int + k))}</>}
      </span>
      <span className="dash" aria-hidden>-</span>
    </span>
  );
}

export function ModelDial({ open = false, surface, rows, current, draft, canCommit, onDraft, onSave, handle, stageRef, bindingsId }: ModelDialProps) {
  const { t } = useI18n();
  const phone = useMatch(`${PHONE_DIAL_QUERY}, ${NARROW_DIAL_QUERY}`, true);
  const models = pickerModels(rows);
  const count = models.length;
  const labOf = models.map((item) => rows.findIndex((row) => row.instance === item.instance));
  const index = Math.max(0, models.findIndex((item) => item.instance.instanceId === draft.instanceId && item.cell.options.some((option) => option.id === draft.model)));
  const item = models[index];
  const lab = labOf[index] ?? 0;
  const efforts = item ? pickerEfforts(item, item.cell) : [];
  const level = efforts.findIndex((option) => option.model ? option.model === draft.model : option.effort === draft.effort);
  const effort = efforts[level];
  const max = effort?.label === "max";
  const locked = (row: PickerRow) => engineBadge(row.instance) !== "ready";
  const lockStatus = item && engineBadge(item.instance);
  const planRequired = item && lockStatus === "sign-in" && needsPaidPlan(item.instance.snapshot);
  const hidePick = lockStatus === "unavailable" && current.instanceId === draft.instanceId && current.model === draft.model;
  const pickable = canCommit(draft);
  const accent = (row?: PickerRow) => modelFamilyAccent(row?.instance.driverKind);
  const step = 360 / Math.max(count, 1);
  const labStep = 360 / Math.max(rows.length, 1);
  const names = models.map((model) => {
    const option = model.cell.options[0]!;
    const contrib = !model.cell.offList && model.cell.options.length === 1 && /-contributor$/i.test(option.id);
    return { name: contrib ? option.label.replace(/\s+contributor$/i, "") : model.cell.label, tag: contrib ? "Contrib" : "", builtOn: option.builtOn };
  });
  const search = models.map((model, j) => `${model.label} ${names[j]!.name}`);
  const intelligence = item ? dialScore(draft.model, effort?.effort, "intelligence") : undefined;
  const intel = intelligence?.score;
  const coding = item ? dialScore(draft.model, effort?.effort, "coding") : undefined;
  const price = item ? dialPrice(draft.model) : undefined;
  const runCost = item ? dialRunCost(draft.model, effort?.effort) : undefined;
  const bigCost = runCost ?? price?.blend;
  const ms = 170;

  // Turn counters only grow, so the bezel and lab ring always take the short way round.
  const track = useRef({ i: index, turn: index, lab, at: 0, lead: 0, labMs: ms });
  if (track.current.i !== index) {
    const delta = shortest(index - track.current.i, count);
    const dir = Math.sign(delta);
    let crossed = 0;
    for (let s = 0, j = track.current.i; s < Math.abs(delta); s++, j = wrap(j + dir, count)) {
      if (labOf[wrap(j + dir, count)] !== labOf[j]) crossed += dir;
    }
    const now = performance.now();
    track.current = { i: index, turn: track.current.turn + delta, lab: track.current.lab + crossed, at: now, lead: now - track.current.at > 250 ? dir : 0, labMs: crossed ? 190 : 170 };
  }
  const { turn, lab: labTurn, lead, labMs } = track.current;

  // The first ring sweep snaps; later ones animate.
  const boot = useRef(true);
  // The face mounts only once the stage has its size: a face laid out at the default size, then restyled and laid out again, cost the open twice.
  const [sized, setSized] = useState(false);
  const [fit, setFit] = useState<{ zoom: number; room: number[]; floor: number; frame?: ReturnType<typeof dialFrame> }>({ zoom: 1, room: PHONE_MIN, floor: 0 });
  const [typed, setTyped] = useState<{ text: string; i: number; on: boolean }>({ text: "", i: -1, on: false });
  const [live, setLive] = useState("");
  const typing = useRef({ text: "", at: 0, timer: 0 });
  const stage = useRef<HTMLDivElement>(null);
  const plane = useRef<HTMLDivElement>(null);
  const tile = useRef<HTMLDivElement>(null);
  const barText = useRef<HTMLSpanElement>(null);
  const caret = useRef<HTMLElement>(null);
  const arcs = useRef<Array<HTMLElement | null>>([]);
  const squiggle = useRef<HTMLSpanElement>(null);
  const intro = useRef<Animation[]>([]);
  const bar = useRef<{ timer: number; anims: Animation[] }>({ timer: 0, anims: [] });
  const ring = useRef({ from: 0, to: 0, start: 0, ms: 0, anims: [] as Animation[] });
  const wave = useRef(0);
  const shown = useRef<{ i?: number; effort?: string; cost?: number }>({});

  useEffect(() => {
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => { boot.current = false; }); });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(bar.current.timer);
      clearTimeout(typing.current.timer);
    };
  }, []);

  // Mouse windows get a 12px text floor (--floor); touch phones keep their sizes.
  useLayoutEffect(() => {
    const resize = () => {
      const width = window.innerWidth;
      const height = window.innerHeight - (stage.current?.parentElement?.getBoundingClientRect().top ?? 0);
      if (!phone) {
        const frame = dialFrame(width, height);
        return setFit({ zoom: frame.zoom, room: [frame.w, frame.h], floor: Math.min(12 / frame.zoom, 13.5), frame });
      }
      const fill = Math.min(width / PHONE_MIN[0], height / PHONE_MIN[1]);
      const mouse = !window.matchMedia(PHONE_DIAL_QUERY).matches;
      setFit({ zoom: fill, room: [mouse ? Math.min(width / fill, MOUSE_ROOM) : width / fill, height / fill], floor: mouse ? 12 / fill : 0 });
    };
    resize();
    setSized(true);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [phone]);

  const quench = () => {
    intro.current.forEach((anim) => anim.cancel());
    intro.current = [];
  };

  const ease = (x: number, spring: number[]) => {
    if (x >= 1) return 1;
    const at = Math.max(x, 0) * (spring.length - 1);
    const k = Math.floor(at);
    return spring[k]! + (spring[k + 1]! - spring[k]!) * (at - k);
  };

  // The ring is two clipped half-arcs; sampling one eased angle keeps them from splitting mid-sweep.
  const sweep = (deg: number) => {
    const state = ring.current;
    const now = performance.now();
    const duration = reducedMotion() || boot.current ? 0 : ms;
    // A forced style read; a zero-duration sweep only needs its end pose.
    const spring = duration ? getComputedStyle(stage.current!).getPropertyValue("--spring").match(/\d*\.\d+|\d+/g)?.map(Number) ?? [0, 1] : [0, 1];
    const from = state.from + (state.to - state.from) * ease(state.ms ? (now - state.start) / state.ms : 1, spring);
    Object.assign(state, { from, to: deg, start: now, ms: duration });
    const parts = [(a: number) => Math.min(Math.max(a, 0), 180), (a: number) => Math.min(Math.max(a - 180, 0), 180), (a: number) => a];
    state.anims.forEach((anim) => anim.cancel());
    state.anims = arcs.current.flatMap((el, j) => el?.animate?.(
      duration ? Array.from({ length: 25 }, (_, s) => ({ transform: `rotate(${parts[j]!(from + (deg - from) * ease(s / 24, spring))}deg)` })) : [{ transform: `rotate(${parts[j]!(deg)}deg)` }],
      { duration, fill: "forwards" },
    ) ?? []);
  };

  const typeOut = (from: number) => {
    const text = barText.current!;
    const n = text.textContent!.length;
    const timing = { duration: (n - from) * 19, delay: from ? 0 : 90, easing: `steps(${Math.max(n - from, 1)})`, fill: "backwards" as const };
    const end = timing.delay + timing.duration;
    bar.current.anims.forEach((anim) => anim.cancel());
    bar.current.anims = [
      text.animate?.({ width: [`${from}ch`, `${n}ch`] }, timing),
      caret.current?.animate?.({ opacity: [1, 0, 1, 0], offset: [0, (end + 160) / (end + 480), (end + 320) / (end + 480), 1], easing: "step-end" }, end + 480),
    ].filter((anim): anim is Animation => Boolean(anim));
  };

  useLayoutEffect(() => {
    if (!sized) return;
    const moved = shown.current.i !== undefined && shown.current.i !== index;
    const landed = max && shown.current.effort !== "max" && shown.current.i !== undefined;
    if (phone && (moved || (shown.current.i !== undefined && shown.current.effort !== effort?.label))) hapticTick(window, undefined, landed ? MAX_BUZZ : undefined);
    const write = () => {
      const text = barText.current!;
      const word = document.createElement("b");
      word.textContent = effort ? modelEffortLabel(effort.label, t) : "-";
      const tail = planRequired ? "" : lockStatus && lockStatus !== "ready" && item ? engineBadgeText(item.instance.snapshot, lockStatus, t)
        : price ? t("model.dial.price", { input: formatUsd(price.input), output: formatUsd(price.output) }) : "";
      text.replaceChildren(`${t("model.dial.effort")} `, word, tail ? ` · ${tail}` : "");
    };
    if (moved) {
      flip(tile.current, "q");
      flip(plane.current, "f");
    } else if (shown.current.i !== undefined && shown.current.effort !== effort?.label) flip(tile.current, "q");
    const open = plane.current!.hasAttribute("data-open");
    clearTimeout(bar.current.timer);
    if (moved) {
      plane.current!.removeAttribute("data-open");
      bar.current.anims.forEach((anim) => anim.cancel());
    }
    if (reducedMotion() || shown.current.i === undefined) {
      write();
      plane.current!.setAttribute("data-open", "");
    } else if (open && !moved) {
      write();
      typeOut(t("model.dial.effort").length + 1);
    } else {
      bar.current.timer = window.setTimeout(() => {
        write();
        plane.current!.setAttribute("data-open", "");
        typeOut(0);
      }, labMs + 250);
    }
    quench();
    if (landed && !reducedMotion()) overdrive();
    if (intel != null && intel * 3.6 !== ring.current.to) sweep(intel * 3.6);
    if (shown.current.cost !== undefined && bigCost !== shown.current.cost) {
      wave.current = (wave.current + 14) % 40;
      squiggle.current?.style.setProperty("--wave", `${-wave.current}px`);
      flip(squiggle.current, "w");
    }
    shown.current = { i: index, effort: effort?.label, cost: bigCost };
    const settle = window.setTimeout(() => setLive(`${item?.label ?? ""} ${besideLab(names[index]?.name ?? "")}, ${t("model.effort")}: ${effort ? modelEffortLabel(effort.label, t) : "-"}`), 220);
    return () => clearTimeout(settle);
  }, [sized, index, effort?.id, lockStatus, planRequired]);

  // Landing on max: the pointer overshoots, a head races the outer arc round once and a shockwave leaves the logo.
  const overdrive = () => {
    const face = stage.current!;
    const race = (a: number) => 110 + 420 * wrap(a - 32.25, 360) / 360;
    const lit = [...face.querySelectorAll<SVGElement>(".dial-gauge[data-on] .dial-notch .lit")].at(-1);
    const anims = [
      lit?.animate?.({ fill: ["#fff", "var(--hot)"] }, 260),
      face.querySelector(".dial-pointer")?.animate?.({ rotate: ["0deg", "16deg", "-3deg", "0deg"], offset: [0, 0.4, 0.75, 1] }, { duration: 320, easing: "ease-out" }),
      ...[...face.querySelectorAll(".dial-overdrive path")].map((seg, k) => seg.animate?.({ opacity: [0, 1] }, { duration: 0, delay: race(RING[k]!), fill: "backwards" })),
      face.querySelector(".dial-overdrive .head")?.animate?.({ rotate: ["27.5deg", "387.5deg"], opacity: [1, 1] }, { duration: 420, delay: 110 }),
      face.querySelector(".dial-shock")?.animate?.([{ scale: 0.25, opacity: 0 }, { opacity: 1, offset: 0.1 }, { scale: 1, opacity: 0 }], { duration: 520, delay: 90, easing: "cubic-bezier(.2, .6, .35, 1)" }),
      face.querySelector(".dial-logo[data-on] .dial-mark")?.animate?.({ scale: ["1", "1.14 .82", "1.18", "1"], offset: [0, 0.25, 0.55, 1] }, { duration: 420, delay: 70, easing: "ease-out" }),
    ];
    if (plane.current!.hasAttribute("data-open")) {
      anims.push(barText.current!.querySelector("b")?.animate?.({ scale: [1.9, 0.92, 1], opacity: [0, 1, 1], offset: [0, 0.55, 1] }, { duration: 240, delay: 40, easing: "ease-out", fill: "backwards" }));
    }
    intro.current = anims.filter((anim): anim is Animation => Boolean(anim));
  };

  const commit = (fromKeyboard = false, button = stage.current?.querySelector("[data-dial-pick]")) => {
    if (!onSave(draft, fromKeyboard, fromKeyboard ? 0 : 140)) return;
    quench();
    if (phone && window.matchMedia(PHONE_DIAL_QUERY).matches) hapticTick();
    const face = stage.current!;
    const fill = { backgroundColor: "var(--accent)", borderColor: "var(--accent)", color: "#050608" };
    button?.animate?.([fill, fill], 180);
    button?.querySelector("kbd")?.animate?.([{ color: "#050608" }, { color: "#050608" }], 180);
    if (!reducedMotion()) button?.animate?.([{ opacity: .6, transform: "scale(1)" }, { opacity: 0, transform: "scale(1.22)" }], { duration: 180, easing: "ease-out", pseudoElement: "::after" });
    const card = face.querySelector('.dial-card[aria-pressed="true"]');
    if (card && !reducedMotion()) card.animate?.([{ borderColor: "var(--accent)" }, { borderColor: getComputedStyle(card).borderColor }], { duration: 180, easing: "ease-out" });
  };

  // Steps stay separate from key handling so pointer and touch input can drive the same moves.
  const go = (j: number) => {
    const target = models[j];
    if (target && j !== index) onDraft(selectPickerModel(target.instance, target.cell.options[0]!.id, draft));
  };
  const stepModel = (dir: number) => onDraft(dialStep(rows, draft, dir));
  const shiftEffort = (dir: number) => onDraft(dialShift(rows, draft, dir));
  const type = (key: string) => {
    const now = performance.now();
    const text = now - typing.current.at < 800 ? typing.current.text + key : key;
    typing.current.text = text;
    typing.current.at = now;
    const found = dialFind(search, text);
    if (found >= 0) go(found);
    setTyped({ text, i: found, on: true });
    clearTimeout(typing.current.timer);
    typing.current.timer = window.setTimeout(() => setTyped((current) => ({ ...current, on: false })), 700);
  };
  useDialTouch(stage, index, PHONE_PITCH * fit.zoom, { step: stepModel, shift: shiftEffort });

  useImperativeHandle(handle, () => ({
    key: (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return false;
      if (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable]")) return false;
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      const moves: Record<string, () => void> = {
        ArrowUp: () => stepModel(-1),
        ArrowDown: () => stepModel(1),
        ArrowLeft: () => shiftEffort(-1),
        ArrowRight: () => shiftEffort(1),
      };
      if (key === "Enter") {
        const target = event.target instanceof Element ? event.target : null;
        if (target && target !== event.currentTarget && (!target.closest(".dial-stage") || (target.closest("button") && !target.closest(".dial-card")))) return false;
        commit(true);
      } else if (moves[key]) {
        quench();
        typing.current.at = 0;
        moves[key]();
      } else if (/^[a-z0-9.]$/.test(key)) {
        quench();
        type(key);
      } else return false;
      event.preventDefault();
      return true;
    },
  }));

  const gauges = [...new Set(models.map((model) => pickerEfforts(model, model.cell).length))].filter((n) => n > 0);
  const { frame } = fit;
  const stageStyle = {
    zoom: fit.zoom,
    "--t": `${labMs}ms`,
    "--turn": turn,
    "--lab": labTurn,
    "--step": step,
    "--lab-step": labStep,
    "--accent": accent(item),
    "--g": `${150 + (level + 0.5) * 240 / Math.max(efforts.length, 1)}deg`,
    "--pw": `${fit.room[0]}px`,
    "--ph": `${fit.room[1]}px`,
    ...(fit.floor && { "--floor": `${fit.floor}px` }),
    ...(frame && { "--m": `${frame.m}px`, "--head": `${frame.head}px`, "--stats": `${frame.stats}px`, "--fs": frame.fs, "--R": `${frame.R}px`, "--cx": `${frame.cx}px`, "--cy": `${frame.cy}px` }),
  } as CSSProperties;
  const effortText = effort ? modelEffortLabel(effort.label, t) : "-";
  const sourceLine = (key: DialStat, reading: ReturnType<typeof dialScore>) => {
    if (reading?.at) return phone ? dialScoreNote(reading, t) : `${dialSource(key)} · ${dialScoreNote(reading, t)}`;
    const value = reading?.score;
    const scores = efforts.length ? efforts.map((option) => measuredScore(option.model ?? draft.model, option.effort, key)) : [value];
    if (value != null) return `${dialSource(key)} · ${scores.every((score) => score === value) ? t("model.dial.allEfforts") : effortText}`;
    const scored = efforts.filter((_, j) => scores[j] != null).map((option) => modelEffortLabel(option.label, t));
    return scored.length ? t("model.dial.noScoreAt", { effort: effortText, levels: scored.join(", ") }) : t("model.dial.notScored");
  };

  return (
    <div ref={stageRef} className="model-dial" data-light={surface === "silk" || undefined} data-clear-face={surface}>
      {(surface === "silk" || surface === "astra-dark") && <DialWave surface={surface} open={open} />}
      <div ref={stage} className="dial-stage" style={stageStyle} data-max={max || undefined} data-phone={phone || undefined}>
        {sized && <>
        <div className="dial-layer dial-scene" aria-hidden>
          <div className="dial-layer dial-scene-base" />
          {rows.map((row, j) => <div key={row.instance.instanceId} className="dial-layer dial-scene-lab" data-on={j === lab || undefined} style={{ "--c": accent(row) } as CSSProperties} />)}
        </div>
        <svg className="dial-orbits" viewBox="0 0 1200 1200" aria-hidden>
          <g fill="none" stroke="var(--dial-line, #ffffff)" strokeOpacity=".05">
            <circle cx="600" cy="600" r="262" />
            <circle cx="600" cy="600" r="380" strokeDasharray="2 10" />
            <circle cx="600" cy="600" r="560" />
          </g>
        </svg>

        <header className="dial-top">
          <h2>{t("model.choose")}</h2>
          <p>{t("model.dial.subtitle", { models: count, labs: rows.length })}</p>
          <div className="dial-pill">{t("model.dial.asOf", { date: MODEL_INDEX_AS_OF })}</div>
        </header>

        <div className="dial-face">
          <svg className="dial-layer dial-spin dial-ticks" viewBox="0 0 480 480" aria-hidden>
            {models.map((model, j) => {
              const d = sector(212, 226, j * step - (step / 2 - 1), j * step + (step / 2 - 1));
              return <g key={`${model.instance.instanceId}:${model.cell.options[0]!.id}`} className="dial-chamber" data-on={j === index || undefined} style={{ "--c": accent(model) } as CSSProperties}><path d={d} fill="var(--dial-line, #fff)" fillOpacity=".07" /><path className="lit" d={d} /></g>;
            })}
            <g stroke="var(--dial-line, #fff)" strokeOpacity=".35" strokeWidth="1.2">
              {models.map((_, j) => {
                if (count < 2 || labOf[j] === labOf[wrap(j + 1, count)]) return null;
                const [x0, y0] = point(208, j * step + step / 2);
                const [x1, y1] = point(230, j * step + step / 2);
                return <line key={j} x1={x0} y1={y0} x2={x1} y2={y1} />;
              })}
            </g>
            <circle cx="240" cy="240" r="232" fill="none" stroke="var(--dial-line, #fff)" strokeOpacity=".06" />
          </svg>
          <svg className="dial-layer dial-spin dial-labring" viewBox="0 0 480 480" aria-hidden>
            <defs><radialGradient id="dial-seg-fill" cx="240" cy="240" r="206" gradientUnits="userSpaceOnUse"><stop offset=".68" stopColor="var(--dial-seg-a, #16181f)" /><stop offset="1" stopColor="var(--dial-seg-b, #0d0f13)" /></radialGradient></defs>
            {rows.map((row, j) => <path key={row.instance.instanceId} d={sector(142, 206, j * labStep - (labStep / 2 - 1), j * labStep + (labStep / 2 - 1))} fill="url(#dial-seg-fill)" stroke="var(--dial-line, #fff)" strokeOpacity=".07" />)}
          </svg>
          {rows.map((row, j) => (
            <svg key={row.instance.instanceId} className="dial-layer dial-wedge" viewBox="0 0 480 480" data-on={j === lab || undefined} style={{ "--c": accent(row), "--j": j } as CSSProperties} aria-hidden>
              <defs>
                <pattern id={`dial-hatch-${j}`} width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="1.6" height="7" fill="currentColor" fillOpacity=".38" /></pattern>
                <radialGradient id={`dial-wash-${j}`} cx="240" cy="240" r="206" gradientUnits="userSpaceOnUse"><stop offset=".68" stopColor="currentColor" stopOpacity=".04" /><stop offset="1" stopColor="currentColor" stopOpacity=".22" /></radialGradient>
              </defs>
              <path d={sector(142, 206, -(labStep / 2 - 1), labStep / 2 - 1)} fill={`url(#dial-wash-${j})`} />
              <path d={sector(142, 206, -(labStep / 2 - 1), labStep / 2 - 1)} fill={`url(#dial-hatch-${j})`} stroke="currentColor" strokeOpacity=".35" />
              <path className="edge" d={sector(203, 207, -(labStep / 2 - 1), labStep / 2 - 1)} fill="currentColor" />
            </svg>
          ))}
          {rows.map((row, j) => (
            <button
              key={row.instance.instanceId}
              type="button"
              className="dial-seg dial-spin"
              data-dial-lab={row.instance.instanceId}
              data-on={j === lab || undefined}
              data-locked={locked(row) || undefined}
              style={{ "--a": `${j * labStep}deg`, "--c": accent(row) } as CSSProperties}
              aria-label={locked(row) ? `${row.label}, ${engineBadgeText(row.instance.snapshot, engineBadge(row.instance), t)}` : row.label}
              onClick={() => go(labOf.indexOf(j))}
            >
              <ProviderMark driverKind={row.instance.driverKind} size={18} className="dial-mark" />
              <ProviderMark driverKind={row.instance.driverKind} size={18} className="dial-mark lit" />
              {locked(row) && <Lock size={10} className="dial-lock" aria-hidden />}
            </button>
          ))}
          <div className="dial-socket" />
          {gauges.map((n) => {
            const notches = Array.from({ length: n }, (_, j) => sector(112, 124, 150 + j * 240 / n + 2.5, 150 + (j + 1) * 240 / n - 2.5));
            const on = n === efforts.length;
            return (
              <svg key={n} className="dial-layer dial-gauge" viewBox="0 0 480 480" data-on={on || undefined} style={on ? { "--effort-heat": effortHeat(level, n) } as CSSProperties : undefined} aria-hidden>
                {notches.map((d, j) => (
                  <g key={j} className="dial-notch" data-lit={(on && j <= level) || undefined} style={{ "--p": j / Math.max(n - 1, 1) } as CSSProperties} onClick={() => on && efforts[j] && onDraft(selectPickerEffort(draft, efforts[j]!))}>
                    <path d={d} fill="var(--dial-line, #fff)" fillOpacity=".07" />
                    <path className="lit" d={d} fill="var(--accent)" />
                  </g>
                ))}
              </svg>
            );
          })}
          <div className="dial-layer dial-overdrive" aria-hidden>
            <svg className="dial-layer" viewBox="0 0 480 480">{RING.map((a) => <path key={a} d={sector(128.5, 132, a - 4.75, a + 4.75)} style={{ "--p": +(wrap(a - 150, 360) / 240).toFixed(3) } as CSSProperties} />)}</svg>
            <i className="dial-layer head" />
            <i className="dial-shock" />
          </div>
          {efforts.length > 0 && <div className="dial-layer dial-spin dial-pointer"><div className="dial-nub" /></div>}
          <div ref={tile} className="dial-tile">
            {rows.map((row, j) => (
              <div key={row.instance.instanceId} className="dial-logo" data-on={j === lab || undefined} style={{ "--c": brandColor(row.instance.driverKind) ?? accent(row), "--j": j } as CSSProperties}>
                <ProviderMark driverKind={row.instance.driverKind} size={72} className="dial-mark" />
              </div>
            ))}
          </div>
          {effort && <div className="dial-effort" aria-hidden>{t("model.effort")}<b>{effortText}</b></div>}
        </div>

        <div className="dial-wheel">
          <div ref={plane} className="dial-plane">
            <div className="dial-bar" aria-hidden><span ref={barText} className="dial-bar-text" /><i ref={caret} className="dial-caret" /></div>
            <div className="dial-link" />
            {models.map((model, j) => {
              const k = shortest(j - index, count);
              const ak = Math.abs(k);
              const fade = (phone ? PHONE_FADE : FADE)[ak];
              const option = j === index ? draft.model : model.cell.options[0]!.id;
              const cost = dialPrice(option);
              return (
                <button
                  key={`${model.instance.instanceId}:${model.cell.options[0]!.id}`}
                  type="button"
                  tabIndex={-1}
                  className="dial-card"
                  data-model-row={model.instance.instanceId}
                  data-model-cell={model.cell.options[0]!.id}
                  aria-pressed={j === index}
                  aria-hidden={(ak > 1 && fade !== undefined) || undefined}
                  style={{ "--k": k, "--ak": ak, "--o": ak === 1 ? `var(--dial-near-fade, ${fade})` : fade ?? 0, "--lag": `${lead && Math.min(Math.max(1 + lead * k, 0), 2) * 10}ms`, pointerEvents: fade ? undefined : "none" } as CSSProperties}
                  onClick={() => (j === index ? commit() : go(j))}
                >
                  <ProviderMark driverKind={model.instance.driverKind} size={18} className="dial-mark" />
                  <span className="dial-card-text">
                    <span className="dial-card-name">{names[j]!.name}{names[j]!.tag && <em>{names[j]!.tag}</em>}</span>
                    {!names[j]!.builtOn && <span className="dial-card-line">{model.cell.offList ? t("model.offList") : option}</span>}
                  </span>
                  <span className="dial-card-badge">{locked(model) ? <Lock size={12} aria-label={engineBadgeText(model.instance.snapshot, engineBadge(model.instance), t)} /> : cost ? dialTier(cost.blend) : runsFree(option) ? t("model.free") : dialRated(model) ? "-" : null}</span>
                </button>
              );
            })}
            {rows.map((row, j) => <div key={row.instance.instanceId} className="dial-frame" data-on={j === lab || undefined} style={{ "--c": accent(row) } as CSSProperties} />)}
          </div>
        </div>

        <nav className="dial-rail" aria-label={t("model.engineAxis")}>
          <button type="button" aria-label={t("model.previousModel")} onClick={() => stepModel(-1)}><ArrowUp size={18} /></button>
          {!hidePick && <button type="button" data-pick aria-label={t("model.dial.pick")} disabled={!pickable} onClick={(event) => commit(false, event.currentTarget)}><Square size={16} /></button>}
          <button type="button" aria-label={t("model.nextModel")} onClick={() => stepModel(1)}><ArrowDown size={18} /></button>
        </nav>
        <div className="dial-typeahead" data-on={typed.on || undefined} data-miss={typed.i < 0 || undefined} aria-hidden>
          {typed.i < 0 ? t("model.dial.noMatch", { query: typed.text }) : <>{typed.text} → <b>{search[typed.i]?.slice(models[typed.i]!.label.length + 1)}</b></>}
        </div>

        <section className="dial-stats" data-unrated={(item && !dialRated(item)) || undefined}>
          {lockStatus === "not-installed"
            ? <div data-dial-setup><EngineSetup className="picker-setup" instance={rows[lab]!.instance} /></div>
            : lockStatus === "sign-in"
            ? <div data-dial-sign-in>
                <EngineSignIn instance={rows[lab]!.instance} forceSignIn buttonLabel={t("engines.signIn")} buttonClassName="dial-cta" />
                {planRequired && <p className="text-[12px] text-ink-secondary">{t("engineConnect.paid")}</p>}
              </div>
            : !hidePick && <button type="button" className="dial-cta" data-dial-pick disabled={!pickable} onClick={(event) => commit(false, event.currentTarget)}>{t("model.dial.pick")} <kbd>Enter</kbd></button>}
          <div className="dial-stat" data-score-at={intelligence?.at}>
            <div className="dial-ring" data-none={intel == null || undefined}>
              <div className="track" />
              <div className="fill">
                <div className="half r"><div ref={(el) => { arcs.current[0] = el; }} className="arc" /></div>
                <div className="half l"><div ref={(el) => { arcs.current[1] = el; }} className="arc" /></div>
                <div className="cap" />
                <div ref={(el) => { arcs.current[2] = el; }} className="cap" />
              </div>
              <div className="num"><Odometer value={intel} int={DIAL_DIGITS.intelligence} dec={1} /></div>
            </div>
            <div className="dial-stat-text"><span className="dial-label">{t("modelIndex.index.intelligence")}</span><span className="dial-src">{sourceLine("intelligence", intelligence)}</span></div>
          </div>
          <div className="dial-stat-text" data-score-at={coding?.at}>
            <span className="dial-label">{t("modelIndex.index.coding")}</span>
            <span className="dial-big"><Odometer value={coding?.score} int={DIAL_DIGITS.coding} dec={1} /></span>
            <span className="dial-src">{sourceLine("coding", coding)}</span>
          </div>
          <div className="dial-stat-text" data-dial-free={runsFree(draft.model) || undefined}>
            <span className="dial-label">{t("modelIndex.index.cost")}</span>
            {runsFree(draft.model) ? <span className="dial-big"><span className="word">{t("model.free")}</span></span> : <><span className="dial-big dial-cost">
              $<Odometer value={bigCost} int={DIAL_DIGITS.cost} dec={2} /><span className="unit">{runCost != null ? t("model.dial.perTask") : "/1M"}</span>
              <span ref={squiggle} className="dial-squiggle" aria-hidden><span className="wipe"><svg viewBox="0 -3 240 16"><path d={`M1 5${SQUIGGLE}`} /></svg></span></span>
            </span>
            <span className="dial-src">{pickerPrice(draft.model) ? `${pickerPrice(draft.model)} ${t("model.pricePerMillion")}` : "-"}</span></>}
          </div>
          {item?.instance.driverKind === "glimmerAgent" && <div className="dial-stat-text" data-dial-local>
            <span className="dial-label">{t("model.dial.runsOn")}</span>
            <span className="dial-big"><span className="word">{t("model.dial.yourPc")}</span></span>
            {names[index]?.builtOn && <span className="dial-src">{t("model.builtOn", { name: names[index].builtOn })}</span>}
          </div>}
        </section>

        <footer className="dial-footer" id={bindingsId}>
          <span className="dial-keys">
            <span><kbd>↑</kbd><kbd>↓</kbd>{t("model.engineAxis")}</span>
            <span><kbd>←</kbd><kbd>→</kbd>{t("model.modelAxis")}</span>
            <span><kbd>Enter</kbd>{t("settings.profile.save")}</span>
            <span><kbd>Esc</kbd>{t("createBot.cancel")}</span>
            <span>{shortcutKeys("pickerStyle").map((key) => <kbd key={key}>{key}</kbd>)}{t("model.style")}</span>
          </span>
          <span>{item?.label.toUpperCase()} · <b>{besideLab(names[index]?.name ?? "").toUpperCase()}</b> · {String(index + 1).padStart(2, "0")}/{String(count).padStart(2, "0")}</span>
        </footer>
        <div className="sr-only" aria-live="polite">{live}</div>
        </>}
      </div>
    </div>
  );
}
