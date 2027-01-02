// The six rooms of the start page. Each shows in glass what its line does, and each has a gate that leads into the next.
// Lengths are in the room's own measure: about 6.5 wide and 4.5 high, the middle at 0.
import { CROP } from "./films";
import type { Glass, Slab } from "./glass";
import { clamp, hash, inOut, lerp, mod, mul, outBack, outCubic, place, smooth, type Mat, type Vec3 } from "./maths";

export const ROOMS = ["make", "phone", "friend", "duo", "brain", "point"] as const;
export type RoomId = (typeof ROOMS)[number];
type Room = {
  /** The moment that says it all, for "Less motion". */
  still: number;
  gate: { m: Mat; half: number };
  /** `t`: seconds since somebody came in. `phone`: this Wink runs on the phone itself. */
  draw(g: Glass, t: number, phone: boolean): void;
};

const WHITE: Vec3 = [1, 1, 1];
/** From 0 to 1, starting at `from`. */
const since = (t: number, from: number, takes = 0.8) => outCubic((t - from) / takes);
/** The film's own seconds: it starts at `from` and runs again and again. */
const film = (t: number, from: number, length: number) => (t < from ? 0 : (t - from) % length);
const hop = (x: number, height = 1) => (x <= 0 || x >= 1 ? 0 : 4 * height * x * (1 - x));
const blink = (t: number, every = 3.7) => {
  const x = mod(t, every);
  return x < 0.16 ? Math.sin((x / 0.16) * Math.PI) : 0;
};

/** A big pane in the room; it sways a little. */
const hang = (x: number, y: number, z: number, rx: number, ry: number, rz: number) => ({
  gate: (gx: number, gy: number, gz: number, half: number) => ({ m: mul(place(x, y, z, rx, ry, rz), place(gx, gy, gz)), half }),
  in: (g: Glass, t: number, inside: () => void, phase = 0) =>
    g.group(x, y + Math.sin(t * 0.8 + phase) * 0.025, z, rx + Math.sin(t * 0.5 + phase) * 0.008, ry + Math.sin(t * 0.4 + phase) * 0.014, rz, 1, inside),
});
const PAGE = hang(0.05, 0.02, 0, 0.06, -0.34, 0.015);
const DESK = hang(-0.55, 0.12, -1, 0.05, 0.24, 0.01);
const HAND = hang(1.05, -0.08, 0.7, 0.04, -0.34, -0.05);
const CHAT = hang(-0.05, -0.12, 0, 0.05, -0.27, 0.01);
const GAME = hang(0, 0.28, -1.3, 0.03, 0, 0);
const DIAL = hang(0.05, 0, 0, 0.1, -0.42, 0.02);
const PROGRAM = hang(-0.12, 0.16, -0.5, 0.05, 0.28, -0.01);
const ASK = hang(0.62, -0.62, 0.9, 0.04, 0.1, 0.01);
const SEAT: Vec3 = [0.62, 1.36, 0.22];

const dots = (g: Glass, x: number, y: number, alpha: number) => {
  for (const i of [0, 1, 2]) g.bar(x + i * 0.15, y, 0.03, 0.038, 0.038, alpha);
};

function bubble(g: Glass, x: number, y: number, hx: number, hy: number, e: number, color?: Vec3, z = 0.1) {
  if (e <= 0) return;
  g.group(x, y, z, 0, 0, 0, lerp(0.7, 1, outBack(e, 1.3)), () => {
    g.slab(0, 0, 0, hx, hy, 0.15, { depth: 0.06, spread: 0.16, alpha: clamp(e * 2), lit: color ? 0.82 : 0, color });
    for (const [i, long] of [1, 0.62].entries()) {
      const w = (hx - 0.17) * long * smooth(0.25 + i * 0.15, 1, e);
      if (w > 0.03) g.bar(-hx + 0.17 + w, hy - 0.15 - i * 0.15, 0.06, w, 0.034, i ? 0.7 : 0.95, { color: color ? WHITE : undefined });
    }
  });
}

/** A person as a round piece of glass. */
const face = (g: Glass, x: number, y: number, z: number, o: Slab = {}) => {
  g.slab(x, y, z, 0.44, 0.44, 0.44, { depth: 0.16, spread: 0.2, ...o });
  g.drawing("person", x, y, z + 0.05, 0.3, 0.3, { alpha: o.alpha, color: o.color ? WHITE : undefined });
};

const phoneBody = (g: Glass, e: number) => {
  g.slab(0, 0, 0, 0.98, 1.88, 0.27, { depth: 0.17, spread: 0.4, alpha: clamp(e * 2) });
  g.slab(0, 0, 0.04, 0.9, 1.8, 0.21, { depth: 0.02, shadow: 0, frost: 0.9, bevel: 0.03, alpha: clamp(e * 2) });
  g.bar(0, 1.6, 0.07, 0.19, 0.05, 0.32);
};
const desk = (g: Glass) => g.slab(0, 0, 0, 2.05, 1.42, 0.17, { depth: 0.12, spread: 0.4, frost: 0.62 });

/** A file leaves the desktop and lands on the phone. */
function file(g: Glass, t: number) {
  const [key, s] = [g.day() ? "desk-day" : "desk-night", film(t, 0.8, 4.6)];
  const wipe = g.has(key) ? clamp((s - 0.1) / 0.7) : 0;
  const stays = 1 - smooth(4, 4.4, s);
  const way = inOut((s - 1.35) / 0.8) * stays;
  const lift = smooth(1, 1.3, s) * stays;
  const e = since(t, 0.35, 1);
  DESK.in(g, t, () => {
    desk(g);
    dots(g, -1.85, 1.27, 0.5);
    g.slab(0, -0.09, 0.04, 1.92, 1.2, 0.12, { clear: 1, crop: CROP.desk, depth: 0.02, shadow: 0, picture: key, pictureAlpha: stays, wipe });
    [-1.25, -0.42, 0.41].forEach((x, i) => {
      const alpha = since(t, 0.2 + i * 0.15) * (1 - wipe * stays);
      if (alpha <= 0) return;
      g.slab(x, 0.3, 0.1, 0.3, 0.38, 0.08, { depth: 0.05, spread: 0.2, alpha });
      g.bar(x, 0.22, 0.16, 0.17, 0.03, 0.8 * alpha);
      g.bar(x - 0.05, 0.1, 0.16, 0.12, 0.03, 0.5 * alpha);
    });
  });
  g.behind();
  g.group(0, (e - 1) * 2.2, (1 - e) * 1.2, (1 - e) * 0.5, 0, 0, 1, () => HAND.in(g, t, () => {
    phoneBody(g, e);
    const there = since(s, 2.1, 0.4) * stays;
    if (there <= 0) return;
    g.bar(-0.12, -0.62, 0.12, 0.46 * there, 0.045, 0.9 * there);
    g.bar(-0.28, -0.8, 0.12, 0.3 * there, 0.034, 0.5 * there);
    g.glow(0, 0.35, 0.1, 1, g.blue(), 0.4 * there * Math.exp(-Math.max(0, s - 2.1) * 2));
  }, 2));
  if (lift <= 0 || !g.has("sheet")) return;
  g.behind();
  const [arc, size] = [Math.sin(way * Math.PI), lerp(0.34, 0.66, way)];
  g.slab(lerp(-0.96, 1.06, way), lerp(0.44, 0.3, way) + arc * 0.75, lerp(-0.6, 1, way) + arc * 0.5, size, size * 1.3, 0.05,
    { clear: 1, crop: CROP.sheet, depth: 0.03, alpha: lift, ry: lerp(0.24, -0.34, way) - arc * 0.5, picture: "sheet" });
}

const DRAW: Record<RoomId, Room> = {
  // a page comes together out of its pieces
  make: { still: 3.4, gate: PAGE.gate(0, 0.52, 0.28, 0.72), draw(g, t) {
    const s = film(t, 1.4, 4.2);
    const key = g.day() ? "page-day" : "page-night";
    const pictureAlpha = 1 - smooth(3.55, 4.1, s);
    const wipe = (i: number) => clamp((s - 0.1 - i * 0.2) / 0.72);
    const on = (i: number) => since(t, 0.1 + i * 0.13, 0.7);
    const piece = (i: number, x: number, y: number, z: number, hx: number, hy: number, round: number, o: Slab) => {
      const [e, off] = [on(i), 1 - on(i)];
      if (e > 0) g.slab(x + off * (i % 2 ? 1.3 : -1.1), y + off * 0.5, z + off * 2.2, hx, hy, round, { ...o, alpha: clamp(e * 1.6), ry: off * (i % 2 ? -0.8 : 0.7), rx: off * 0.5 });
      return e;
    };
    const line = (i: number, x: number, y: number, z: number, hx: number, hy: number, alpha: number) => {
      const e = smooth(0.5, 1, on(i));
      if (e > 0) g.bar(x - hx * (1 - e), y, z, hx * e, hy, alpha);
    };
    PAGE.in(g, t, () => {
      g.slab(0, 0, 0, 2.2, 1.62, 0.17, { depth: 0.14, spread: 0.42, frost: 0.62 });
      dots(g, -2, 1.43, 0.55);
      g.slab(0.05, 1.43, 0.02, 0.86, 0.078, 0.078, { depth: 0.02, shadow: 0, frost: 0.6 });
      piece(0, 0, 0.52, 0.2, 2.02, 0.72, 0.12, { clear: 1, crop: CROP.hero, depth: 0.08, picture: key, pictureAlpha, wipe: wipe(0) });
      line(1, -1.12, 0.3, 0.33, 0.7, 0.085, 1);
      line(1, -1.38, 0.06, 0.33, 0.44, 0.05, 0.62);
      if (piece(2, 1.42, 0.1, 0.4, 0.43, 0.155, 0.155, { lit: 0.9, color: g.blue(), depth: 0.07 }) > 0.8) g.bar(1.42, 0.1, 0.49, 0.2, 0.028, 1, { color: WHITE });
      [-1.38, 0, 1.38].forEach((x, i) => {
        if (piece(3 + i, x, -0.9, 0.18, 0.64, 0.5, 0.11, { depth: 0.06 }) <= 0.9) return;
        const alpha = smooth(0.9, 1, on(3 + i));
        g.slab(x, -0.74, 0.26, 0.54, 0.24, 0.07, { clear: 1, crop: CROP.tiles[i], depth: 0.02, shadow: 0, alpha, picture: `${key}-${i}`, pictureAlpha, wipe: wipe(i + 1) });
        g.bar(x - 0.2, -1.12, 0.26, 0.32, 0.038, 0.9 * alpha);
        g.bar(x - 0.3, -1.25, 0.26, 0.22, 0.026, 0.5 * alpha);
      });
    });
    g.behind();
    const jump = hop((t - 2.35) / 0.5, 0.16);
    g.bot(-2.05, -1.3 + jump + Math.sin(t * 1.1) * 0.03, 1, 0.46 * since(t, 0, 0.6), "nova", { ry: 0.3 + Math.sin(t * 0.7) * 0.06, rx: 0.08, rz: 0.05 - jump * 0.5, blink: blink(t) });
  } },

  // the chat on the big screen, the code on the phone, then the same chat in the hand
  phone: { still: 2.6, gate: HAND.gate(0, 0.1, 0.2, 0.92), draw(g, t, phone) {
    if (phone) return file(g, t);
    const u = t < 6.4 ? t : 2.1 + ((t - 6.4) % 4.3);
    const on = smooth(3, 3.4, u) * (1 - smooth(5.8, 6.3, u));
    const e = since(t, 0.35, 1);
    DESK.in(g, t, () => {
      desk(g);
      dots(g, -1.85, 1.24, 0.5);
      bubble(g, -0.95, 0.72, 0.72, 0.22, since(t, 0.2));
      bubble(g, 0.55, 0.14, 0.86, 0.22, since(t, 0.45), g.blue());
      bubble(g, -0.85, -0.44, 0.82, 0.22, since(t, 0.7));
    });
    g.behind();
    g.group(0, (e - 1) * 2.2, (1 - e) * 1.2, (1 - e) * 0.5, 0, 0, 1, () => HAND.in(g, t, () => {
      phoneBody(g, e);
      const alpha = since(t, 1, 0.9) * (1 - on);
      if (alpha > 0) {
        const z = lerp(0.62, 1, alpha);
        g.slab(0, 0.22, 0.12, 0.78 * z, 0.78 * z, 0.13, { depth: 0.05, spread: 0.2, alpha });
        g.drawing("code", 0, 0.22, 0.16, 0.655 * z, 0.655 * z, { alpha });
        if (u > 2.1 && u < 3.4) {
          const y = 0.22 + 0.76 * Math.cos((u - 2.1) * 3.6);
          const scan = smooth(2.1, 2.3, u) * (1 - on);
          g.glow(0, y, 0.22, 0.95, [0.25, 0.65, 1], 0.55 * scan, 0.34);
          g.bar(0, y, 0.24, 0.8, 0.012, scan);
        }
        g.bar(0, -0.88, 0.12, 0.34, 0.04, 0.8 * alpha);
        g.bar(0, -1.04, 0.12, 0.22, 0.03, 0.45 * alpha);
      }
      if (on > 0) g.slab(0, -0.1, 0.12, 0.8, 1.5, 0.16, { clear: 1, crop: CROP.hand, depth: 0.03, shadow: 0, alpha: on, picture: g.day() ? "hand-day" : "hand-night", wipe: clamp((u - 3.3) / 0.75) });
    }, 2));
  } },

  // one seat is free, somebody takes it and shows something
  friend: { still: 4.4, gate: CHAT.gate(...SEAT, 0.42), draw(g, t) {
    const [come, after] = [since(t, 1.2, 1), t - 2.1];
    const s = film(t, 2.5, 4.4);
    CHAT.in(g, t, () => {
      g.slab(0, -0.14, 0, 2.12, 1.36, 0.19, { depth: 0.14, spread: 0.42, frost: 0.62 });
      bubble(g, -1.05, 0.44, 0.86, 0.26, since(t, 0.2), undefined, 0.12);
      bubble(g, 0.92, -0.18, 0.94, 0.26, since(t, 0.5), g.blue(), 0.12);
      if (g.has("gift")) {
        const e = outBack(since(after, 0.2, 0.6), 1.2);
        if (after > 0.2) g.slab(-1, -0.78, 0.16, 0.84 * e, 0.52 * e, 0.13, { clear: 1, crop: CROP.gift, depth: 0.08, spread: 0.2, alpha: clamp(e * 2), picture: "gift", pictureAlpha: 1 - smooth(3.7, 4.2, s), wipe: clamp((s - 0.15) / 0.7) });
      } else bubble(g, -0.86, -0.86, 1, 0.3, since(after, 0.35, 0.6), g.violet(), 0.12);
      face(g, -0.62, SEAT[1], SEAT[2]);
      g.slab(...SEAT, 0.47, 0.47, 0.47, { ring: [0.43, 0.022, 0, 0], depth: 0.03, shadow: 0, lit: 0.5 + 0.3 * Math.sin(t * 3), bevel: 0.02, alpha: 1 - 0.65 * come });
      if (after > 0 && after < 1.2) g.glow(SEAT[0], SEAT[1], 0.3, 0.5 + after * 1.2, [0.45, 0.4, 1], 0.8 * (1 - after / 1.2));
      g.bar(0, SEAT[1], SEAT[2], 0.13 * come, 0.022, 0.9 * come);
    });
    g.behind();
    if (come <= 0) return;
    const off = 1 - come;
    CHAT.in(g, t, () => g.group(SEAT[0] + off * 2.3, SEAT[1] + off * 0.3 + hop(come, 0.35), SEAT[2] + off * 2.4 + 0.02, 0, off * 1.6, 0, 1, () =>
      face(g, 0, 0, 0, { lit: 0.35, color: g.violet(), alpha: clamp(come * 2.4) })));
  } },

  // two bots and a star in front of their game
  duo: { still: 2.02, gate: GAME.gate(0, 0.1, 0.1, 0.8), draw(g, t) {
    const [beat, s] = [Math.max(0, t - 0.9) / 1.05, film(t, 1.1, 4.4)];
    const [throwNo, f] = [Math.floor(beat), beat % 1];
    const to = throwNo % 2 ? -1 : 1;
    const across = (x: number) => lerp(-1.02, 1.02, 0.5 + to * (x - 0.5));
    const touch = (bot: number) => {
      const last = throwNo > 0 && (to > 0 ? 0 : 1) === bot ? f : (to > 0 ? 1 : 0) === bot ? f - 1 : 9;
      return Math.exp(-Math.abs(last) * 9);
    };
    GAME.in(g, t, () => {
      const [pictureAlpha, wipe] = [1 - smooth(3.7, 4.2, s), clamp((s - 0.1) / 0.75)];
      g.slab(0, 0, 0, 2.35, 1.42, 0.18, { depth: 0.12, spread: 0.42, frost: 0.5 });
      g.slab(0, 0, 0.03, 2.22, 1.29, 0.12, { clear: 0.9, crop: CROP.game, depth: 0.02, shadow: 0, bevel: 0.04, picture: "game", pictureAlpha, wipe });
      const [run, plain] = [t * 0.34, g.has("game") ? 1 - wipe * pictureAlpha : 1];
      for (let i = -2; i < 3; i++) {
        const x = i * 1.24 - mod(run, 1.24) + 0.5;
        const alpha = (1 - smooth(1.7, 2.15, Math.abs(x))) * plain;
        if (alpha > 0) g.slab(x, -0.72 + hash(mod(Math.floor(run / 1.24) + i, 97)) * 0.34, 0.12, 0.44, 0.1, 0.06, { spread: 0.12, alpha });
      }
    });
    g.behind();
    for (const [i, who] of (["nova", "lyra"] as const).entries()) {
      const [side, e, hit] = [i ? 1 : -1, since(t, 0.1 + i * 0.2), touch(i)];
      g.bot(side * 1.38 * (1.8 - e * 0.8), -0.62 - (1 - e) * 0.6 + hop(mod(t + i * 0.5, 1.05) / 1.05, 0.05), 0.9, 0.72 * e, who, { ry: -side * 0.48, rx: -0.02, rz: side * hit * 0.1, blink: blink(t + i * 1.3, 3.1) });
      if (hit > 0.05) g.glow(side * 1.38 * 0.72, -0.1, 1.1, 0.8, i ? [0.2, 0.7, 1] : [0.5, 0.45, 1], hit * 0.5);
    }
    if (t <= 0.7) return;
    const alpha = smooth(0.7, 1, t);
    for (let i = 5; i > 0; i--) {
      const trail = f - i * 0.045;
      if (trail > 0) g.glow(across(trail), 0.18 + hop(trail), 1, 0.2 - i * 0.02, [0.45, 0.72, 1], 0.5 * alpha * (1 - i / 6));
    }
    g.glow(across(f), 0.18 + hop(f), 1, 0.62, [0.55, 0.75, 1], 0.7 * alpha);
    g.drawing("star", across(f), 0.18 + hop(f), 1.02, 0.27, 0.27, { rz: t * 2.2 * to, alpha });
  } },

  // the dial turns and stops at another brain
  brain: { still: 5, gate: DIAL.gate(0, 0, 0.2, 0.56), draw(g, t) {
    const [u, fifth] = [Math.max(0, t - 1.1), (Math.PI * 2) / 5];
    const turn = Math.floor(u / 1.6) + inOut((u % 1.6) / 1.1);
    const chosen = mod(Math.round(turn), 5);
    const locked = 1 - 2 * Math.abs(turn - Math.round(turn));
    const s = g.has("dark") ? film(t, 0.9, 4.8) : 0;
    const back = smooth(0.05, 0.8, s) * (1 - smooth(4.1, 4.7, s));
    const e = since(t, 0, 0.9);
    const angle = (i: number) => (i - turn) * fifth;
    const lit = (i: number) => (i === chosen ? smooth(0.2, 0.9, locked) : 0);
    if (back > 0) {
      g.slab(0.1, 0.06, -1.5, 2.75, 1.62, 0.17, { clear: 1, crop: CROP.night, depth: 0.1, spread: 0.3, alpha: back, ry: -0.16, picture: "dark", wipe: clamp((s - 0.35) / 0.75) });
      g.glow(2.02, 0.52, -1.3, 0.75, [1, 0.74, 0.36], 0.95 * back * smooth(0.75, 1, locked) * smooth(1.2, 1.5, s));
      g.behind();
    }
    DIAL.in(g, t, () => g.group(-0.95 * back, -0.42 * back, (1 - e) * -2 + 0.3 * back, 0, 0, (1 - e) * -1.6, lerp(0.7, 1, e) * (1 - 0.36 * back), () => {
      g.slab(0, 0, -0.12, 1.96, 1.96, 1.96, { ring: [1.9, 0.012, 0, 0], depth: 0.02, shadow: 0, lit: 0.6, bevel: 0.01, alpha: 0.5 * e });
      for (let i = 0; i < 25; i++) {
        const a = angle(i / 5);
        if (i % 5) g.bar(Math.cos(a) * 1.8, Math.sin(a) * 1.8, -0.1, 0.05, 0.012, 0.45 * e, { rz: a });
      }
      for (let i = 0; i < 5; i++) g.slab(0, 0, lit(i) * 0.16, 1.7, 1.7, 0.1, { piece: [1.26, 0.4, fifth / 2 - 0.035, angle(i)], depth: 0.2, spread: 0.24, bevel: 0.1, alpha: e, lit: lit(i) * 0.62, color: lit(i) ? g.blue() : undefined });
      for (let i = 0; i < 5; i++) {
        const [a, r] = [angle(i), 0.3 + lit(i) * 0.05];
        g.drawing(`mark-${i}`, Math.cos(a) * 1.26, Math.sin(a) * 1.26, 0.06 + lit(i) * 0.18, r, r, { alpha: e * lerp(0.72, 1, lit(i)), color: lit(i) > 0.5 ? WHITE : undefined });
      }
      g.glow(0, 0, 0.05, 1.3, [0.3, 0.45, 1], 0.5 * locked * e);
      g.slab(0, 0, 0.1, 0.66, 0.66, 0.66, { depth: 0.2, spread: 0.22, alpha: e });
      const r = 0.4 * lerp(0.8, 1, locked);
      g.drawing(`mark-${chosen}`, 0, 0, 0.16, r, r, { alpha: e * smooth(0.1, 0.8, locked) });
    }));
  } },

  // another program, the mouse on something in it, and the small window beside it
  point: { still: 5, gate: ASK.gate(0.2, -0.36, 0.1, 0.44), draw(g, t, phone) {
    const key = phone ? "snap" : "news";
    const real = g.has(key);
    const u = real ? t % 5.6 : t;
    const stays = real ? 1 - smooth(4.9, 5.4, u) : 1;
    const wipe = real ? clamp((u - 0.3) / 0.7) : 0;
    const way = inOut((u - 0.7) / 0.8) * stays;
    const hit = u - 1.6;
    const pick = smooth(0, 0.25, hit) * stays;
    const e = outBack((u - 1.85) / 0.4, 1.2) * stays;
    const [aimX, aimY] = !real ? [-0.12, 0.1] : phone ? [0.1, 0.3] : [-0.62, 0.16];
    PROGRAM.in(g, t, () => {
      g.slab(0, 0, 0, 2.2, 1.45, 0.15, { depth: 0.12, spread: 0.42, frost: 0.62 });
      dots(g, -2, 1.28, 0.5);
      const rows = 1 - wipe * stays;
      for (let r = 0; rows > 0 && r < 6; r++) {
        for (let c = 0; c < 4; c++) {
          const w = 0.16 + hash(r * 7 + c) * 0.18;
          if (r !== 2 || c !== 1) g.bar(-1.84 + c * 1.02 + w, 0.92 - r * 0.42, 0.03, w, r ? 0.034 : 0.044, (r ? 0.34 : 0.72) * rows);
        }
        if (r < 5) g.bar(0, 0.71 - r * 0.42, 0.02, 2.02, 0.004, 0.22 * rows);
      }
      if (!real) {
        g.slab(-0.38, 0.08, 0.05, 0.46, 0.19, 0.07, { depth: 0.05, spread: 0.14, lit: 0.16 + 0.5 * pick, color: g.blue() });
        g.bar(-0.38, 0.08, 0.12, 0.25, 0.044, 1, { color: WHITE });
        return;
      }
      g.slab(0, -0.08, 0.05, 2.08, 1.24, 0.1, { clear: 1, crop: CROP.read, depth: 0.02, shadow: 0, alpha: wipe > 0 ? stays : 0, picture: key, wipe });
      if (pick <= 0) return;
      const [x, y, w, h] = phone ? [0.02, -0.06, 1.1, 0.98] : [-0.93, -0.28, 0.98, 0.84];
      for (const [dx, dy, hx, hy] of [[0, h, w, 0.016], [0, -h, w, 0.016], [w, 0, 0.016, h], [-w, 0, 0.016, h]]) g.bar(x + dx, y + dy, 0.09, hx, hy, pick, { color: g.blue() });
    });
    g.behind();
    const [x, y] = [lerp(1.9, aimX, way), lerp(-1.3, aimY, way)];
    if (hit > 0 && hit < 0.7) g.slab(x - 0.02, y + 0.1, 0.7, 0.6, 0.6, 0.6, { ring: [0.12 + hit * 0.55, 0.014, 0, 0], depth: 0.01, shadow: 0, bevel: 0.01, lit: 1, alpha: 1 - hit / 0.7 });
    if (e > 0) ASK.in(g, t, () => g.group(-0.9 * (1 - e), 0.3 * (1 - e), 0, 0, 0, 0, lerp(0.4, 1, e), () => {
      const [typed, h] = [smooth(2.2, 2.8, u), lerp(0.27, 0.8, inOut((u - 3) / 0.5))];
      g.slab(0.2, 0.27 - h, 0, 1.42, h, 0.27, { spread: 0.34, alpha: clamp(e * 2), lit: wipe > 0.3 ? 0.86 : 0, color: g.day() ? [0.93, 0.95, 1] : [0.09, 0.12, 0.29] });
      g.bot(-0.94, 0, 0.12, 0.145, "nova", { glass: { depth: 0.2, shadow: 0 } });
      g.bar(-0.7 + 0.48 * typed, 0, 0.12, 0.48 * typed + 0.001, 0.04, 0.95 * smooth(0, 0.1, typed));
      g.slab(1.33, 0, 0.12, 0.165, 0.165, 0.165, { depth: 0.05, spread: 0.1, lit: 0.9, color: g.blue() });
      g.bar(1.33, -0.005, 0.18, 0.012, 0.06, 1, { color: WHITE });
      g.bar(1.305, 0.035, 0.18, 0.034, 0.012, 1, { color: WHITE, rz: 0.8 });
      g.bar(1.355, 0.035, 0.18, 0.034, 0.012, 1, { color: WHITE, rz: -0.8 });
      for (const [i, w] of [1.18, 1.02, 0.6].entries()) {
        const n = since(u, 3.3 + i * 0.2, 0.5);
        if (n > 0) g.bar(-1.02 + w * n, -0.46 - i * 0.2, 0.12, w * n, 0.04, (i ? 0.7 : 0.95) * n);
      }
    }));
    g.drawing("pointer", x + 0.1, y - 0.16, 1, 0.17, 0.255, { alpha: since(u, 0.3, 0.4) * stays, color: wipe > 0.5 || !g.day() ? WHITE : undefined });
  } },
};

export const roomAt = (i: number): Room => DRAW[ROOMS[i]];
