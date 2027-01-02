// The start page's glass as one running scene: the way through the six rooms, the eye that travels it, and where in the chat the picture stands.
import { waveLight } from "../astra-wave";
import { startScene, type SceneApi } from "../scene-host";
import { drawings } from "./drawings";
import { dropPhotos, FILMS, photo, type FilmWords } from "./films";
import { createFlat } from "./flat";
import { createGlass, type Glass, type Light, type Skin } from "./glass";
import { clamp, direction, inverse, lens, lerp, lookAt, mod, mul, outCubic, place, point, smooth, unit, type Vec3 } from "./maths";
import { roomAt, ROOMS } from "./rooms";
import { skinOf } from "./skin";
import { frameOf, NONE, PAGE, type Four, type Spot } from "./spot";

type Options = {
  layer: HTMLElement;
  /** The chat whose background the glass bends. */
  chat: HTMLElement;
  /** Rooms that show the phone's own film. */
  handheld: boolean[];
  /** The icons on the dial, in their order. */
  marks: SVGSVGElement[];
  words: FilmWords;
  /** Another room comes; the next one follows in `rest` ms more than the tour's own pause. */
  onRoom(room: number, rest: number): void;
};

export const DWELL = 5400;
const COUNT = ROOMS.length;
const HEIGHT = 4.5;
const EYE: Vec3 = [0, 0, 8];
const MIDDLE: Vec3 = [0, 0, 0];
const WHOLE: Four = [0, 0, 1, 1];
/** A picture at 1/60 s takes 16 ms; one that stays over 21 is drawn the light way. */
const SLOW = 21;

/** The eye on its way through a room's gate. Lengths shrink with the gate, so the next room always comes at the same pace. */
function travel(room: number, p: number) {
  const { m, half } = roomAt(room).gate;
  const s = (2 * half) / HEIGHT;
  const next = mul(m, place(0, 0, -EYE[2] * s, 0, 0, 0, s));
  const near = (s ** p - s) / (1 - s);
  const nearer = (s ** Math.min(1, p * 1.55) - s) / (1 - s);
  const mix = (a: Vec3, b: Vec3, x: number): Vec3 => [lerp(a[0], b[0], x), lerp(a[1], b[1], x), lerp(a[2], b[2], x)];
  return {
    next, s, size: s ** p,
    eye: mix(point(next, EYE), EYE, near),
    target: mix(point(next, MIDDLE), MIDDLE, nearer),
    up: mix([0, 1, 0], unit(direction(next, [0, 1, 0])), smooth(0.1, 0.9, p)),
  };
}

const software = (gl: WebGL2RenderingContext) => {
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  return /swiftshader|llvmpipe|softpipe|basic render|software/i.test(String(gl.getParameter(info?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER)));
};

function openGlass() {
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, failIfMajorPerformanceCaveat: true, powerPreference: "high-performance" });
  return { canvas, gl, glass: gl && !software(gl) ? createGlass(canvas, gl) : null };
}
let ready: ReturnType<typeof openGlass> | undefined;
/** Asking a graphics card for a context and its shaders holds the page up. Done before the page is needed, the next stage takes it. */
export function readyGlass() {
  ready ??= openGlass();
}
function takeGlass() {
  const made = ready?.gl?.isContextLost() ? undefined : ready;
  ready = undefined;
  return made ?? openGlass();
}

export type Stage = ReturnType<typeof createStage>;

export function createStage({ layer, chat, handheld, marks, words, onRoom }: Options) {
  let api: SceneApi;
  const { canvas: made, glass: first } = takeGlass();
  let canvas = made;
  let glass: Glass | null = first;
  let flat: ReturnType<typeof createFlat> | null = null;
  let skin: Skin;
  let spot = PAGE;
  let part = WHOLE;
  let strip = false;
  let leaving = false;
  let wide = 0;
  let high = 0;
  let stopped = false;

  let clock = 0;
  let u = 0;
  let [from, to] = [0, 0];
  let [moveAt, takes, restAt] = [0, 0, 0];
  let touring = true;
  const born = ROOMS.map(() => 0);
  const aim = { x: 0, y: 0 };
  const tilt = { x: 0, y: 0 };
  let dive = 0;
  let diving: { at: number; takes: number; dive(p: number): number; done(): void } | null = null;
  const own = { seconds: 4.2, lamp: 0.25 };
  let [seen, average, slow] = [0, 16, 0];

  const at = () => mod(Math.round(to), COUNT);

  function travelTo(room: number, ms: number, wait: number) {
    [from, to] = [u, room];
    [moveAt, takes, restAt] = [clock, ms, clock + ms];
    born[mod(room, COUNT)] = clock + wait;
    if (api.reduced()) {
      u = from = to;
      restAt = clock;
      paint();
    }
    onRoom(at(), restAt - clock);
  }

  function step(dt: number) {
    clock += dt;
    const k = 1 - Math.exp(-dt / 260);
    tilt.x += (aim.x - tilt.x) * k;
    tilt.y += (aim.y - tilt.y) * k;
    own.seconds += dt / 1000;
    own.lamp += ((strip ? 0.49 : 0.25) - own.lamp) * (1 - Math.exp(-dt / 300));
    if (diving) {
      const p = clamp((clock - diving.at) / diving.takes);
      dive = diving.dive(p);
      if (p === 1) {
        const { done } = diving;
        diving = null;
        done();
      }
    }
    if (strip) return;
    if (clock < restAt) {
      const p = clamp((clock - moveAt) / takes);
      const late = p < 0.5 ? 8 * p ** 4 : 1 - 8 * (1 - p) ** 4;
      u = lerp(from, to, lerp(p * p * (3 - 2 * p), late, 0.55));
      return;
    }
    const rest = clock - restAt;
    u = to + 0.055 * smooth(0, DWELL * 1.15, rest);
    if (touring && rest > DWELL) travelTo(Math.round(to) + 1, 1750, 700);
  }

  function light(): Light {
    const [w, h] = [chat.clientWidth, chat.clientHeight];
    const { seconds, lamp } = skin.ribbon && chat.hasAttribute("data-scene-painted") ? waveLight : own;
    return { phase: (seconds * 2 * Math.PI) / 12, form: clamp((1.35 * h) / Math.max(1, w), 1, 1.52), lamp };
  }

  function paint() {
    if (stopped || !wide || !high || !(glass || flat)) return;
    const base = Math.floor(u + 1e-6);
    const [i, p] = [mod(base, COUNT), dive || clamp(u - base)];
    const way = travel(i, p);
    const k = way.size;
    const ahead = unit([way.target[0] - way.eye[0], way.target[1] - way.eye[1], way.target[2] - way.eye[2]]);
    const side = Math.hypot(ahead[0], ahead[2]) || 1;
    const seconds = clock / 1000;
    const sway = (tilt.x * 1.1 + Math.sin(seconds * 0.43) * 0.22) * k;
    const eye: Vec3 = [way.eye[0] - (ahead[2] / side) * sway, way.eye[1] + (-tilt.y * 0.6 + Math.sin(seconds * 0.57) * 0.1) * k, way.eye[2] + (ahead[0] / side) * sway];
    const [x0, x1, y0, y1] = shown;
    const [roomWide, roomHigh] = strip ? [6.7, 4.55] : [5.3, 4.3];
    const form = wide / high;
    const fy = Math.min((2 * (y1 - y0) * EYE[2]) / roomHigh, (2 * (x1 - x0) * EYE[2] * form) / roomWide);
    const look = lookAt(eye, way.target, way.up);
    const view = mul(lens(fy / form, fy, 0.045 * k, 90, 1 - x0 - x1, y0 + y1 - 1), look);
    const near = dive ? 0 : smooth(0.1, 0.5, p);
    const [j, fade] = [(i + 1) % COUNT, 1 - smooth(0.42, 0.9, p)];
    const age = (room: number) => (api.reduced() ? roomAt(room).still : Math.max(0, clock - born[room]) / 1000);

    if (flat) {
      const theme = skin.day ? "light-" : "dark-";
      const drift: [number, number] = [Math.sin(seconds * 0.43) * 0.05 - tilt.x * 0.1, Math.sin(seconds * 0.57) * 0.04 + tilt.y * 0.07];
      flat.begin(skin, strip ? part : null);
      if (near > 0) flat.room(theme + ROOMS[j], mul(view, way.next), near, 9, drift);
      flat.room(theme + ROOMS[i], view, fade, api.reduced() ? 9 : age(i), drift);
      return flat.rim(rim);
    }
    if (!glass) return;
    glass.begin(skin, light(), part, strip ? PAGE : spot, strip);
    if (near > 0) {
      glass.look({ view: mul(view, way.next), look: mul(look, way.next), at: point(inverse(way.next), eye), alpha: near, size: way.s });
      roomAt(j).draw(glass, age(j), handheld[j]);
    }
    glass.look({ view, look, at: eye, alpha: fade, size: 1 });
    roomAt(i).draw(glass, age(i), handheld[i]);
    if (skin.ribbon && !leaving) glass.ribbon();
  }

  // The box as this canvas sees it: without a graphics card the canvas is only as large as the picture.
  let shown = PAGE.box;
  let rim = NONE;
  function fit() {
    const [W, H] = [layer.clientWidth, layer.clientHeight];
    if (!W || !H) return;
    let cut: Four = WHOLE;
    rim = NONE;
    shown = strip ? PAGE.box : spot.box;
    if (flat && !strip) {
      const [x0, x1, y0, y1] = spot.box;
      ({ cut, fades: rim } = frameOf(spot, W, H));
      shown = [(x0 - cut[0]) / cut[2], (x1 - cut[0]) / cut[2], (y0 - cut[1]) / cut[3], (y1 - cut[1]) / cut[3]];
    }
    [wide, high] = [cut[2] * W, cut[3] * H];
    Object.assign(canvas.style, { left: `${cut[0] * 100}%`, top: `${cut[1] * 100}%`, width: `${cut[2] * 100}%`, height: `${cut[3] * 100}%` });
    part = WHOLE;
    if (strip) {
      const r = ((wide / high) * chat.clientHeight) / Math.max(1, chat.clientWidth);
      const w = Math.min(0.9, r);
      part = [0.5 - w / 2, clamp(0.47 - w / r / 2, 0, 1 - w / r), w, w / r];
    }
    const density = Math.min(devicePixelRatio || 1, 2, Math.sqrt((flat ? 13e5 : 24e5) / (wide * high)));
    const [w, h] = [Math.round(wide * density), Math.round(high * density)];
    if (canvas.width !== w || canvas.height !== h) Object.assign(canvas, { width: w, height: h });
    glass?.resize();
  }

  /** The light way: a new canvas, because one that had a graphics card never gives a pen. */
  function lighten() {
    if (flat || stopped) return;
    glass?.dispose();
    glass = null;
    const fresh = document.createElement("canvas");
    canvas.replaceWith(fresh);
    canvas = fresh;
    flat = createFlat(canvas, () => host.running() || paint());
    layer.dataset.flat = "";
    fit();
    paint();
  }

  const frame = () => new Promise<number>((done) => requestAnimationFrame(done));
  async function film(room: number) {
    const { day } = skin;
    if (flat) return flat.load(["-glass", ""].map((film) => `${day ? "light" : "dark"}-${ROOMS[room]}${film}`));
    const { needs, pictures } = FILMS[ROOMS[room]];
    const photos = Object.fromEntries(await Promise.all(needs(day, handheld[room]).map(async (name) => [name, await photo(name)] as const)));
    for (const [key, draw] of pictures(photos, day, handheld[room], words)) {
      if (stopped || glass?.has(key)) continue;
      // A picture a frame: each costs a few milliseconds on its way to the graphics card.
      if (host.running()) await frame();
      glass?.picture(key, draw());
    }
    if (!stopped && !host.running()) paint();
  }
  /** The film that shows now comes first, the others while it plays. */
  async function films() {
    const first = at();
    for (let i = 0; i < COUNT; i++) await film((first + i) % COUNT);
  }

  const host = startScene(layer, {
    pauseOnBlur: false,
    create(scene) {
      api = scene;
      skin = skinOf(api);
      layer.append(canvas);
      if (glass) {
        for (const [key, picture] of drawings(marks)) glass.picture(key, picture);
        canvas.addEventListener("webglcontextlost", (event) => {
          event.preventDefault();
          lighten();
        });
      }
      return {
        frame(_t, dt) {
          const now = performance.now();
          const real = now - seen;
          seen = now;
          if (real < 150) average = lerp(average, real, 0.04);
          slow = average > SLOW ? slow + 1 : 0;
          step(dt);
          paint();
          if (slow > 40) lighten();
          return true;
        },
        event(event) {
          if (event.name === "skin") skin = skinOf(api);
          if (event.name === "motion" && !api.reduced()) return api.wake();
          if (api.reduced()) {
            u = from = to = Math.round(to);
            restAt = clock;
            dive = 0;
          }
          if (!host.running()) paint();
        },
        dispose() {
          stopped = true;
          glass?.dispose();
          layer.remove();
        },
      };
    },
  });
  if (!glass) lighten();
  const sizes = new ResizeObserver(() => {
    fit();
    paint();
  });
  sizes.observe(layer);
  host.emit({ name: "motion" });

  function plunge(ms: number, way: (p: number) => number): Promise<void> {
    if (api.reduced() || !host.running()) {
      dive = 0;
      return Promise.resolve();
    }
    return new Promise((done) => {
      diving = { at: clock, takes: ms, dive: way, done };
    });
  }

  return {
    layer,
    films,
    /** Shows a room and stays there; the tour is over. */
    show(room: number) {
      touring = false;
      if (at() === room) return;
      let target = Math.round((u - room) / COUNT) * COUNT + room;
      if (Math.abs(target - u) > COUNT / 2) target += target > u ? -COUNT : COUNT;
      const ms = 420 + 260 * Math.min(4, Math.abs(target - u));
      travelTo(target, ms, ms * 0.42);
    },
    /** At this room at once, as if somebody had been here all the time. */
    stand(room: number) {
      touring = false;
      u = from = to = room;
      restAt = clock;
      born[room] = clock;
      onRoom(room, 0);
    },
    tilt(x: number, y: number) {
      Object.assign(aim, { x, y });
    },
    place(next: Spot) {
      spot = next;
      fit();
      paint();
    },
    skin() {
      host.emit({ name: "skin" });
      void films();
    },
    /** Into the pressed line's own room; what is left of the way there goes faster. */
    async leave(room: number) {
      this.show(room);
      leaving = true;
      const rest = Math.min(restAt - clock, 240);
      if (rest > 0) {
        [from, moveAt, takes, restAt] = [u, clock, rest, clock + rest];
        await plunge(rest, () => 0);
      }
      await plunge(170, (p) => 0.5 * p * p);
    },
    /** Out of the way of the words and into the strip on top of a card, still on the way through the gate. */
    lend(into: HTMLElement, room: number): Promise<void> {
      const passing = dive > 0;
      into.append(layer);
      strip = true;
      leaving = false;
      u = from = to = room;
      dive = passing ? 0.5 : 0;
      if (!passing) born[room] = clock + 200;
      fit();
      paint();
      return plunge(560, (p) => 0.5 * (1 - outCubic(p)));
    },
    home(into: HTMLElement) {
      into.append(layer);
      strip = leaving = false;
      dive = 0;
      diving = null;
      fit();
    },
    /** What it shows now, as a picture that stays behind. */
    still(): HTMLCanvasElement {
      paint();
      const copy = document.createElement("canvas");
      Object.assign(copy, { width: canvas.width, height: canvas.height });
      copy.getContext("2d")?.drawImage(canvas, 0, 0);
      return copy;
    },
    stop() {
      sizes.disconnect();
      host.stop();
      dropPhotos();
      diving?.done();
    },
  };
}
