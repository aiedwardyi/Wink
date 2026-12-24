import { memo, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { EASE_STANDARD, MOTION_LARGE_MS, MOTION_MODERATE_MS } from "@/lib/motion";
import { LIGHT_SKIN_IDS, useSkin, type SkinId } from "@/lib/skins";
import { startScene } from "@/scenes/scene-host";
import "@/skins/precision-arcade.css";

// Cell coordinates trace the Wink header art at a 17px pitch.
const COLS = 89;
const ROWS = 30;
// [row, first col, last col]
const CHEVRON = [[5,47,50],[6,47,51],[7,47,52],[8,47,53],[9,48,55],[10,49,56],[11,50,57],[12,51,58],[13,52,59],[14,54,60],[15,53,59],[16,52,59],[17,51,58],[18,50,57],[19,49,55],[20,47,54],[21,47,53],[22,47,53],[23,47,51],[24,48,49]];
const CURSOR = [[20,63,70],[21,63,71],[22,62,71],[23,63,70],[24,63,70]];
// [row, col]
const STARS = [[0,49],[1,60],[2,45],[2,54],[2,63],[3,66],[5,59],[6,39],[6,55],[6,59],[8,42],[9,62],[10,38],[10,45],[10,60],[10,70],[12,46],[13,39],[15,51],[15,64],[17,47],[18,65],[21,55],[21,57],[22,60],[25,63],[28,56],[29,54],[29,58]];
const SOFT_STARS = [[0,70],[1,23],[2,20],[2,33],[2,85],[3,86],[4,28],[4,30],[5,36],[5,40],[5,71],[9,29],[12,25],[12,80],[13,21],[13,69],[14,24],[16,22],[16,78],[18,33],[18,70],[18,76],[19,28],[20,31],[20,80],[21,35],[22,22],[22,24],[24,30],[25,33],[25,87],[26,69],[26,84],[27,80],[28,33],[28,69],[28,72],[29,80]];
// The middle of the chevron and cursor: the banner centers here.
const FOCUS = [59.5, 15];
const STROKE_TOP = 5.5;
const STROKE_BOTTOM = 25;
const STROKE_COLS = 26;
const MIN_CELL = 6;
const FONT = { fontFamily: '"JetBrains Mono", "Cascadia Mono", Consolas, monospace', fontWeight: 700 };
const openedTranscripts = new Set<string>();

/** Ms until the light that starts at the left reaches a mark. */
const reach = (row: number, col: number) => Math.max(0, Math.min(1120, (col - 42) * 32 + row * 6));

// While a bot works the light of the opening comes again every ROUND_MS, for as long as the scenes roll in one turn.
const ROUND_MS = 2000;
const ROLL_CAP_MS = 30000;
// One mark's turn, as prompt-banner-twinkle has it.
const SWELL = 1.7;
const FLASH_MS = MOTION_LARGE_MS + MOTION_MODERATE_MS;
const LIGHT_MS = 1120 + FLASH_MS;
const single = ([row, from, to]: number[]) => Array.from({ length: to - from + 1 }, (_, offset) => [row, from + offset]);
const INKS = [
  { fill: "var(--prompt-chevron)", fillOpacity: 0.6, marks: SOFT_STARS },
  { fill: "var(--prompt-chevron)", fillOpacity: 1, marks: [...STARS, ...CHEVRON.flatMap(single)] },
  { fill: "var(--prompt-cursor)", fillOpacity: 1, marks: CURSOR.flatMap(single) },
];
// Marks the light reaches together share a strip. A strip is a layer of its own that only fades, so a light costs the page no work per frame.
const STRIP_MS = 32;
const STRIPS = Array.from({ length: 1120 / STRIP_MS + 1 }, (_, turn) => ({ delay: turn * STRIP_MS, inks: INKS.map((): number[][] => []) }));
INKS.forEach(({ marks }, ink) => marks.forEach((mark) => STRIPS[Math.round(reach(mark[0], mark[1]) / STRIP_MS)].inks[ink].push(mark)));
const LIGHT = STRIPS.filter(({ inks }) => inks.some((marks) => marks.length)).map(({ delay, inks }) => {
  const marks = inks.flat();
  const rows = marks.map(([row]) => row);
  const cols = marks.map(([, col]) => col);
  const top = Math.min(...rows);
  // A swollen mark reaches into the cell before its own.
  const left = Math.min(...cols) - 1;
  // All strips share one clock: with its own delay each would wake the page when its turn starts and when it ends.
  const flash = [
    { opacity: 0 },
    { opacity: 0, offset: delay / LIGHT_MS, easing: EASE_STANDARD },
    { opacity: 1, offset: (delay + FLASH_MS * 0.32) / LIGHT_MS, easing: EASE_STANDARD },
    { opacity: 0, offset: (delay + FLASH_MS) / LIGHT_MS },
    { opacity: 0 },
  ];
  return { delay, flash, inks, marks, top, left, height: Math.max(...rows) + 1 - top, width: Math.max(...cols) + 1 - left };
});

/** Apart from the light, so that its rounds never draw the marks again. */
const LightStrips = memo(function LightStrips({ cell }: { cell: number }) {
  const size = cell * 0.56;
  // A mark swells around its middle: 0.6em in, 0.36em above the baseline.
  const glyphs = (marks: number[][], swell: number) => ({
    fontSize: size * swell,
    x: marks.flatMap(([, col]) => [-0.6, 0].map((glyph) => col * cell + size * (0.6 + glyph * swell))).join(" "),
    y: marks.map(([row]) => row * cell + cell * 0.72 + size * 0.36 * (swell - 1)).flatMap((y) => [y, y]).join(" "),
    children: ">.".repeat(marks.length),
  });
  return LIGHT.map(({ delay, inks, marks, top, left, height, width }) => (
    <svg
      key={delay}
      viewBox={`${left * cell} ${top * cell} ${width * cell} ${height * cell}`}
      className="absolute"
      style={{ top: `${top / ROWS * 100}%`, left: `${left / COLS * 100}%`, width: `${width / COLS * 100}%`, height: `${height / ROWS * 100}%` }}
      {...FONT}
    >
      <text className="prompt-light-rest" {...glyphs(marks, 1)} />
      {INKS.map(({ fill, fillOpacity }, ink) => inks[ink].length > 0 && <text key={ink} className="prompt-light-mark" fill={fill} fillOpacity={fillOpacity} {...glyphs(inks[ink], SWELL)} />)}
    </svg>
  ));
});

/** Mounted only while a bot works or its last light is on its way: at rest the art stands alone. */
const PromptLight = memo(function PromptLight({ cell, working, loop, opening, art, boxRef }: {
  cell: number;
  working: boolean;
  loop: boolean;
  /** The art plays its own first light now, so the next one waits for it. */
  opening: boolean;
  art: RefObject<SVGSVGElement | null>;
  boxRef: RefObject<HTMLDivElement | null>;
}) {
  const [passing, setPassing] = useState(false);
  const next = useRef(0);
  const shown = working || passing;
  useLayoutEffect(() => {
    if (opening) next.current = performance.now() + ROUND_MS;
  }, [opening]);
  useLayoutEffect(() => {
    if (shown && boxRef.current && art.current) boxRef.current.style.cssText = art.current.style.cssText;
  }, [shown, art, boxRef]);
  useEffect(() => {
    const box = boxRef.current;
    if (!working || !box) return;
    let rounds = loop ? Infinity : ROLL_CAP_MS / ROUND_MS;
    const host = startScene(box, {
      pauseOnBlur: true,
      create: (api) => ({
        frame() {
          const now = performance.now();
          if (now >= next.current) {
            next.current = now + ROUND_MS;
            rounds--;
            const light = LIGHT.map(({ flash }, strip) => box.children[strip].animate(flash, LIGHT_MS));
            light[0].onfinish = () => setPassing(false);
            setPassing(true);
          }
          return rounds > 0;
        },
        idle: () => next.current - performance.now(),
        event: ({ name }) => {
          if (name === "busy") api.wake();
        },
        dispose: () => undefined,
      }),
    });
    host.emit({ name: "busy" });
    // Only the next light is called off; the one on its way finishes.
    return () => host.stop();
  }, [working, loop, boxRef]);
  return shown ? <div ref={boxRef} data-prompt-light className="absolute"><LightStrips cell={cell} /></div> : null;
});

export const PromptBanner = memo(function PromptBanner({ transcriptKey, cell, intro, backdrop = false, working = false, tileSkin }: {
  transcriptKey: string;
  cell: number;
  intro: HTMLDivElement | null;
  backdrop?: boolean;
  /** A bot of this chat works and the chat is on screen. */
  working?: boolean;
  /** The theme whose picker tile this fills, in its own look; its light loops. */
  tileSkin?: SkinId;
}) {
  const [openedWithMessages] = useState(backdrop);
  const [firstOpen] = useState(() => !openedTranscripts.has(transcriptKey));
  const active = useSkin();
  const light = LIGHT_SKIN_IDS.has(tileSkin ?? active);
  const clipRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const lightRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    openedTranscripts.add(transcriptKey);
  }, [transcriptKey]);
  useLayoutEffect(() => {
    const clip = clipRef.current;
    const svg = svgRef.current;
    // The sibling is in the DOM before React attaches its ref.
    const transcript = tileSkin ? clip?.parentElement : clip?.parentElement?.querySelector<HTMLElement>(":scope > [data-orbit-transcript]");
    if (!transcript || !clip || !svg) return;

    const fit = () => {
      // Settings scales up as it opens, so a tile takes its layout size.
      const box = tileSkin ? { top: 0, width: transcript.offsetWidth, height: transcript.offsetHeight } : transcript.getBoundingClientRect();
      const introEnd = intro?.lastElementChild?.getBoundingClientRect().bottom;
      const top = introEnd === undefined ? 0 : Math.max(0, introEnd - box.top + transcript.scrollTop);
      const height = Math.max(0, box.height - top);
      const pitch = Math.min(cell, height / (STROKE_BOTTOM - STROKE_TOP), box.width / STROKE_COLS);
      clip.style.top = `${top}px`;
      clip.style.height = `${height}px`;
      const tooSmall = !tileSkin && pitch < MIN_CELL;
      clip.style.visibility = tooSmall ? "hidden" : "";
      if (tooSmall) return;

      // Keep the original center until the chevron or cursor needs more room.
      const centered = box.height / 2 - FOCUS[1] * pitch - top;
      const y = Math.min(height - STROKE_BOTTOM * pitch, Math.max(-STROKE_TOP * pitch, centered));
      for (const box of [svg, lightRef.current]) {
        if (!box) continue;
        box.style.top = `${y}px`;
        box.style.left = `calc(50% - ${FOCUS[0] * pitch}px)`;
        box.style.width = `${COLS * pitch}px`;
        box.style.height = `${ROWS * pitch}px`;
      }
    };
    if (typeof ResizeObserver === "undefined") {
      fit();
      return;
    }
    // The first resize notification sizes a populated backdrop without forcing layout on open.
    if (!openedWithMessages) fit();
    const observer = new ResizeObserver(fit);
    observer.observe(transcript);
    if (intro) observer.observe(intro);
    return () => observer.disconnect();
  }, [cell, intro, openedWithMessages, tileSkin]);

  const id = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const size = cell * 0.56;
  // JetBrains Mono advances 0.6em, so the dot sits right after its chevron.
  const xs = (from: number, to: number) => {
    const out: number[] = [];
    for (let col = from; col <= to; col++) out.push(col * cell, col * cell + size * 0.6);
    return out.join(" ");
  };
  const run = (row: number, from: number, to: number) => (
    <text key={`${row}:${from}`} x={xs(from, to)} y={row * cell + cell * 0.72}>{">.".repeat(to - from + 1)}</text>
  );
  const mark = (row: number, col: number) => (
    <text key={`${row}:${col}`} className="prompt-banner-mark" x={xs(col, col)} y={row * cell + cell * 0.72} style={{ animationDelay: `${reach(row, col)}ms` }}>{">."}</text>
  );
  const stroke = ([row, from, to]: number[]) => Array.from({ length: to - from + 1 }, (_, offset) => mark(row, from + offset));
  const tile = (color: string) => `url(#${id}-${color}-tile)`;
  const cells = (ranges: number[][]) => ranges.map(([row, from, to = from]) =>
    `M${from * cell} ${row * cell}H${(to + 1) * cell}V${(row + 1) * cell}H${from * cell}Z`,
  ).join("");
  const w = COLS * cell;
  const h = ROWS * cell;
  return (
    <div ref={clipRef} aria-hidden data-prompt-banner data-prompt-banner-open={openedWithMessages && firstOpen || undefined} data-prompt-banner-twinkle={!openedWithMessages && firstOpen || undefined} data-prompt-banner-light={light || undefined} className="pointer-events-none absolute inset-x-0 overflow-hidden" style={{ visibility: "hidden" }}>
      <svg
        ref={svgRef}
        width={w}
        height={h}
        viewBox={`0 0 ${w} ${h}`}
        className="absolute"
        {...FONT}
        fontSize={size}
      >
        <defs>
          {/* The grid thins out toward the banner's edges, as in the art; the glyphs stay sharp. */}
          <radialGradient id={`${id}-fade`} cx="0.5" cy="0.5" r="0.5">
            <stop offset="0" stopColor="#fff" />
            <stop offset="0.55" stopColor="#fff" stopOpacity="0.7" />
            <stop offset="1" stopColor="#fff" stopOpacity="0" />
          </radialGradient>
          <mask id={`${id}-grid`} maskUnits="userSpaceOnUse" x="0" y="0" width={w} height={h}>
            <rect width={w} height={h} fill={`url(#${id}-fade)`} />
          </mask>
          {openedWithMessages && ["grid", "chevron", "cursor"].map((color) => (
            <pattern key={color} id={`${id}-${color}-tile`} width={cell} height={cell} patternUnits="userSpaceOnUse">
              <text x={xs(0, 0)} y={cell * 0.72} fill={`var(--prompt-${color})`}>{">."}</text>
            </pattern>
          ))}
        </defs>
        <g className="prompt-banner-grid" mask={`url(#${id}-grid)`}>
          {openedWithMessages
            ? <rect width={w} height={h} fill={tile("grid")} />
            : Array.from({ length: ROWS }, (_, row) => run(row, 0, COLS - 1))}
        </g>
        {openedWithMessages ? (
          <>
            <path className="prompt-banner-ink" d={cells(SOFT_STARS)} fill={tile("chevron")} fillOpacity={0.6} />
            <path className="prompt-banner-ink" d={cells(STARS)} fill={tile("chevron")} />
            <path className="prompt-banner-ink prompt-banner-stroke" d={cells(CHEVRON)} fill={tile("chevron")} />
            <path className="prompt-banner-ink prompt-banner-stroke" d={cells(CURSOR)} fill={tile("cursor")} />
          </>
        ) : (
          <>
            <g fill="var(--prompt-chevron)">
              <g fillOpacity={0.6}>{SOFT_STARS.map(([row, col]) => mark(row, col))}</g>
              <g>{STARS.map(([row, col]) => mark(row, col))}</g>
              <g className="prompt-banner-stroke">{CHEVRON.flatMap(stroke)}</g>
            </g>
            <g className="prompt-banner-stroke" fill="var(--prompt-cursor)">{CURSOR.flatMap(stroke)}</g>
          </>
        )}
      </svg>
      <PromptLight cell={cell} working={working} loop={Boolean(tileSkin)} opening={!openedWithMessages && firstOpen} art={svgRef} boxRef={lightRef} />
    </div>
  );
});
