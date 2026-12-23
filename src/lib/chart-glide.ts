import { inZoom, panZoom, zoomAt, zoomBetween, type ChartSpot, type ChartZoom } from "./chart-zoom";
import { reducedMotion } from "./phone-swipe";

export type Plot = { left: number; right: number; top: number; bottom: number };
type Item = { el: SVGElement; kind: "dot" | "nudge" | "label" | "leader" | "line" | "corner" | "x" | "y"; at: ChartSpot[]; from: number[]; to: number[]; live: boolean };
type Move = { from: ChartZoom; to: ChartZoom; ms: number; start?: number };

// A wheel that started on the page keeps scrolling it while the chart passes under the cursor.
const WHEEL_LATCH_MS = 400;
const STEP_MS = 180;
const RESET_MS = 260;
const SLIDE_MS = 130;
// Past the frame's edge by more than any mark reaches, so nothing of it shows.
const REACH = 24;
// Marks and names are placed for the target while the picture still moves, so both come to rest together:
// this far into a glide, or once a long scroll or drag has left the last placement this far behind.
const PLACE_AT = 0.25;
const PLACE_ZOOM = 1.5;
const PLACE_PAN = 0.25;
const FRAME_MS = 1000 / 60;
// One late frame moves the picture on by no more than this, so a busy moment slows it instead of making it jump.
// Frames that keep coming late count in full, or a slow computer would fall behind the wheel.
const LATE_MS = 25;

const ease = (p: number) => 1 - (1 - Math.min(1, Math.max(0, p))) ** 3;
const numbers = (text: string | null | undefined) => (text?.match(/-?[\d.]+(?:e-?\d+)?/g) ?? []).map(Number);

/**
 * Wheel zoom and drag for the desktop chart. The picture glides from frame to frame toward the wheel's target;
 * React lays the chart out for that target on the way, and marks and names slide from where they were painted.
 */
export function glideChart(el: SVGSVGElement, chart: {
  target: { current: ChartZoom };
  suppress: { current: boolean };
  plot: () => Plot;
  hide: () => void;
  /** Writes the layout for `zoom` and calls `laid` before it returns. */
  place: (zoom: ChartZoom) => void;
}) {
  const { target, suppress } = chart;
  let view = target.current;
  let placed = target.current;
  let moving = false;
  let move: Move | undefined;
  let slide: { start?: number } | undefined;
  let slid = 1;
  let resting = false;
  let items: Item[] = [];
  let painted = new Map<Element, number[]>();
  let written = new Map<Element, string>();
  let shown = new Map<Element, string>();
  let still = false;
  let frame = 0;
  let lastFrame: number | undefined;
  let lastGap = 0;
  let clock = 0;
  let wheel: { page: boolean; time: number } | null = null;
  let wheelBox: DOMRect | undefined;
  let grab: ChartSpot | null = null;

  /** Reads what React laid out for `placed`: chart positions that zoom, and pixel offsets from them that do not. */
  const scan = () => {
    const { left, right, top, bottom } = chart.plot();
    const spot = (x: number, y: number): ChartSpot => ({
      x: placed.x + (x - left) / (right - left) / placed.scale,
      y: placed.y + (y - top) / (bottom - top) / placed.scale,
    });
    const next: Item[] = [];
    const add = (item: Omit<Item, "from">) => {
      const before = painted.get(item.el);
      const known = before?.length ? before : undefined;
      // A name that has no room fades where it is; one that finds room appears in place.
      const to = !item.live && known ? known : item.to;
      const wasLive = items.find((old) => old.el === item.el)?.live;
      next.push({ ...item, to, from: known?.length === to.length && wasLive ? known : to });
    };
    for (const dot of el.querySelectorAll<SVGGElement>("[data-mi-point]")) {
      add({ el: dot, kind: "dot", at: [{ x: Number(dot.dataset.miX), y: Number(dot.dataset.miY) }], to: [], live: true });
      const nudge = dot.querySelector<SVGGElement>("[data-mi-nudge]");
      if (nudge) add({ el: nudge, kind: "nudge", at: [], to: numbers(nudge.dataset.miNudge), live: true });
    }
    for (const pin of el.querySelectorAll<SVGElement>("[data-mi-ax]")) {
      const x = Number(pin.dataset.miAx), y = Number(pin.dataset.miAy);
      if (pin.tagName.toLowerCase() === "text") {
        add({ el: pin, kind: "label", at: [spot(x, y)], to: [Number(pin.dataset.miX) - x, Number(pin.dataset.miY) - y], live: pin.hasAttribute("data-mi-label") });
      } else {
        const ends = numbers(pin.dataset.miLeader);
        add({ el: pin, kind: "leader", at: [spot(x, y)], to: ends.map((v, i) => v - (i % 2 ? y : x)), live: ends.length > 0 });
      }
    }
    for (const line of el.querySelectorAll<SVGPathElement>("[data-mi-track]")) {
      const track = numbers(line.dataset.miTrack);
      const at: ChartSpot[] = [], to: number[] = [];
      for (let i = 0; i < track.length; i += 4) {
        at.push({ x: track[i]!, y: track[i + 1]! });
        to.push(track[i + 2]!, track[i + 3]!);
      }
      add({ el: line, kind: "line", at, to, live: true });
    }
    for (const corner of el.querySelectorAll<SVGPathElement>("[data-mi-corner]")) {
      const [x, y] = numbers(corner.dataset.miCorner);
      add({ el: corner, kind: "corner", at: [{ x: x!, y: y! }], to: [], live: true });
    }
    for (const mark of el.querySelectorAll<SVGGElement>("[data-mi-tick]")) {
      const n = Number(mark.dataset.miTick);
      add({ el: mark, kind: mark.dataset.miAxis === "x" ? "x" : "y", at: [{ x: n, y: n }], to: [], live: !mark.hasAttribute("data-mi-leave") });
    }
    items = next;
  };

  const put = (item: Item, value: string, apply: (value: string) => void) => {
    if (written.get(item.el) === value) return;
    written.set(item.el, value);
    apply(value);
  };
  const paint = () => {
    const { left, right, top, bottom } = chart.plot();
    const px = (at: ChartSpot) => left + (at.x - view.x) * view.scale * (right - left);
    const py = (at: ChartSpot) => top + (at.y - view.y) * view.scale * (bottom - top);
    // Shown while in the frame, and already on the way in: what slides in from the edge is then solid when the picture stops.
    const within = (value: number, axis: "x" | "y") => [view, target.current].some((zoom) => value >= zoom[axis] - 1e-6 && value <= zoom[axis] + 1 / zoom.scale + 1e-6);
    const away = (x: number, y: number) => x < left - REACH || x > right + REACH || y < top - REACH || y > bottom + REACH;
    for (const item of items) {
      const { el: node, kind, at, from, to } = item;
      const offset = slid < 1 ? to.map((v, i) => from[i]! + (v - from[i]!) * slid) : to;
      painted.set(node, offset);
      const first = at[0]!;
      const move = (x: number, y: number) => {
        put(item, shift(x, y), (value) => { node.style.transform = value; });
      };
      const show = (inside: boolean) => {
        const opacity = inside && item.live ? "1" : "0";
        if (shown.get(node) === opacity) return;
        shown.set(node, opacity);
        node.style.opacity = opacity;
      };
      if (kind === "dot") {
        if (moving && shown.get(node) === "0" && away(px(first), py(first))) continue;
        move(px(first), py(first));
        show(inZoom(view, first) || inZoom(target.current, first));
      } else if (kind === "nudge") {
        put(item, offset.some(Boolean) ? `translate(${offset[0]!.toFixed(1)} ${offset[1]!.toFixed(1)})` : "", (value) => {
          if (value) node.setAttribute("transform", value);
          else node.removeAttribute("transform");
        });
      } else if (kind === "label") {
        if (moving && !item.live && slid === 1) continue;
        move(px(first) + offset[0]!, py(first) + offset[1]!);
      } else if (kind === "leader") {
        if (moving && !item.live && slid === 1) continue;
        const x = Number(node.dataset.miAx), y = Number(node.dataset.miAy);
        node.setAttribute("transform", `translate(${px(first) - x} ${py(first) - y})`);
        if (offset.length) {
          const [x1, y1, x2, y2] = offset.map((v, i) => (v + (i % 2 ? y : x)).toFixed(1));
          put(item, `path("M${x1} ${y1}L${x2} ${y2}")`, (value) => node.style.setProperty("d", value));
        }
      } else if (kind === "line") {
        put(item, linePath(at.map((spot, i) => ({ x: px(spot) + offset[2 * i]!, y: py(spot) + offset[2 * i + 1]! }))), (value) => node.style.setProperty("d", value));
      } else if (kind === "corner") {
        put(item, cornerPath({ x: left, y: top }, { x: px(first), y: py(first) }), (value) => node.style.setProperty("d", value));
      } else {
        move(kind === "x" ? px(first) : 0, kind === "x" ? 0 : py(first));
        show(within(first[kind], kind));
      }
    }
  };

  const request = () => { if (!frame) frame = requestAnimationFrame(tick); };
  const tick = (now: number) => {
    frame = 0;
    if (!moving) return;
    // A glide starts at the frame before it, so the first frame after a step already moves.
    const before = clock;
    const gap = lastFrame === undefined ? FRAME_MS : Math.max(0, now - lastFrame);
    clock += Math.min(gap, Math.max(LATE_MS, lastGap));
    lastGap = gap;
    lastFrame = now;
    let done = 1;
    if (move) {
      move.start ??= before;
      done = move.ms ? Math.min(1, (clock - move.start) / move.ms) : 1;
      view = done < 1 ? zoomBetween(move.from, move.to, ease(done)) : move.to;
      if (done === 1) move = undefined;
    }
    if (slide) {
      slide.start ??= before;
      const p = still ? 1 : (clock - slide.start) / SLIDE_MS;
      slid = ease(p);
      if (p >= 1) slide = undefined;
    }
    if (!(behind(done) && place())) paint();
    if (move || slide) resting = false;
    else if (placed !== target.current || grab) return;
    // Ends one frame after the last change, or that change would run at the slow pace of a tab switch.
    else if (resting) return finish();
    else resting = true;
    request();
  };
  const behind = (done: number) => {
    const to = target.current;
    if (move || !grab) return done >= PLACE_AT || Math.abs(Math.log(view.scale / placed.scale)) > Math.log(PLACE_ZOOM);
    return Math.max(Math.abs(to.x - placed.x), Math.abs(to.y - placed.y)) * to.scale > PLACE_PAN;
  };
  // Laid out inside the frame that shows it: between frames the browser would style the whole chart twice.
  const place = () => {
    if (placed === target.current) return false;
    chart.place(target.current);
    return placed === target.current;
  };
  const begin = () => {
    if (moving) return;
    moving = true;
    still = reducedMotion();
    lastFrame = undefined;
    lastGap = 0;
    painted = new Map();
    written = new Map();
    shown = new Map();
    items = [];
    scan();
    for (const item of items) painted.set(item.el, item.to);
    el.setAttribute("data-mi-gesture", "");
    chart.hide();
  };
  /** Back to exactly what React rendered. */
  const finish = () => {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    move = slide = undefined;
    resting = false;
    slid = 1;
    wheelBox = undefined;
    if (!grab) suppress.current = false;
    if (!moving) return;
    moving = false;
    painted = new Map();
    items = [];
    scan();
    view = placed;
    paint();
    for (const { el: node, kind } of items) if (kind === "leader") node.removeAttribute("transform");
    painted = new Map();
    written = new Map();
    shown = new Map();
    items = [];
    el.setAttribute("data-mi-zoom", String(placed.scale));
    el.removeAttribute("data-mi-gesture");
  };
  const glide = (to: ChartZoom, ms: number) => {
    begin();
    target.current = to;
    move = { from: view, to, ms: still ? 0 : ms };
  };

  const point = (at: { clientX: number; clientY: number }): ChartSpot => ({ x: at.clientX, y: at.clientY });
  const onPageWheel = (e: WheelEvent) => {
    if (!(e.target instanceof Node && el.contains(e.target))) wheel = { page: true, time: e.timeStamp };
  };
  const onWheel = (e: WheelEvent) => {
    const latched = wheel && e.timeStamp - wheel.time < WHEEL_LATCH_MS ? wheel.page : false;
    // Chromium scrolls a wheel that began off the chart before dispatching it, uncancelable, with the chart now under the cursor.
    const page = latched || !e.cancelable || (!e.ctrlKey && (Math.abs(e.deltaX) > Math.abs(e.deltaY) || (e.deltaY > 0 && target.current.scale === 1)));
    wheel = { page, time: e.timeStamp };
    if (page) return;
    e.preventDefault();
    const dy = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 800 : 1);
    // Measured once per gesture: a read after each paint would force a second style pass every frame.
    wheelBox ??= el.getBoundingClientRect();
    const { left, right, top, bottom } = chart.plot();
    const to = zoomAt(target.current, target.current.scale * 2 ** (-dy * (e.ctrlKey ? 0.01 : 0.003)), {
      x: (e.clientX - wheelBox.left - left) / (right - left),
      y: (e.clientY - wheelBox.top - top) / (bottom - top),
    });
    if (to.scale === target.current.scale) return;
    glide(to, STEP_MS);
    suppress.current = true;
    request();
  };
  const onGrab = (e: MouseEvent) => {
    if (e.button !== 0 || target.current.scale === 1) return;
    e.preventDefault();
    grab = point(e);
    suppress.current = true;
    el.setAttribute("data-mi-drag", "");
    window.addEventListener("mousemove", onPan);
    window.addEventListener("mouseup", onDrop);
  };
  const onPan = (e: MouseEvent) => {
    if (!grab) return;
    const at = point(e);
    const { left, right, top, bottom } = chart.plot();
    const delta = { x: (at.x - grab.x) / (right - left), y: (at.y - grab.y) / (bottom - top) };
    grab = at;
    begin();
    // The hand moves the picture directly; a glide still running moves along with it.
    view = panZoom(view, delta);
    target.current = panZoom(target.current, delta);
    if (move) move = { ...move, from: panZoom(move.from, delta), to: target.current };
    else view = target.current;
    request();
  };
  const release = () => {
    grab = null;
    window.removeEventListener("mousemove", onPan);
    window.removeEventListener("mouseup", onDrop);
    el.removeAttribute("data-mi-drag");
  };
  const onDrop = () => {
    release();
    suppress.current = Boolean(move);
    if (!moving) return;
    paint();
    place();
    request();
  };
  const onReset = () => {
    if (target.current.scale === 1) return;
    glide({ scale: 1, x: 0, y: 0 }, RESET_MS);
    suppress.current = true;
    place();
    request();
  };
  window.addEventListener("wheel", onPageWheel, { capture: true, passive: true });
  el.addEventListener("wheel", onWheel, { passive: false });
  el.addEventListener("mousedown", onGrab);
  el.addEventListener("dblclick", onReset);

  return {
    /** React just wrote the layout for `zoom`; put the moving picture back over it before the browser paints. */
    laid(zoom: ChartZoom) {
      if (!moving) {
        placed = view = zoom;
        return;
      }
      placed = zoom;
      written = new Map();
      shown = new Map();
      scan();
      slide = {};
      slid = 0;
      paint();
      request();
    },
    /** Drops any gesture and leaves the chart as rendered. */
    reset() {
      release();
      finish();
      view = placed = target.current;
    },
    stop() {
      release();
      finish();
      window.removeEventListener("wheel", onPageWheel, true);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("mousedown", onGrab);
      el.removeEventListener("dblclick", onReset);
    },
  };
}

/** The one way a mark's place is written, so a place that did not change is not written again. */
export function shift(x: number, y: number) {
  const round = (value: number) => Math.round(value * 1000) / 1000;
  return `translate(${round(x)}px, ${round(y)}px)`;
}

export function linePath(spots: ChartSpot[]) {
  return `path("${spots.map((spot, i) => `${i ? "L" : "M"}${spot.x.toFixed(1)} ${spot.y.toFixed(1)}`).join("")}")`;
}

export function cornerPath(from: ChartSpot, to: ChartSpot) {
  return `path("M${from.x} ${from.y}H${to.x}V${to.y}H${from.x}Z")`;
}
