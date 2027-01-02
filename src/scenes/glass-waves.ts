// Glass Waves: sheets of iridescent glass loop round the chat on a black
// ground, in the colours of the glass wallpaper: amber over the top, lime and
// teal down the right, blue and indigo along the bottom, violet, gold and rose
// up the left. Each sheet is drawn from its centre line, so its edges stay one
// device pixel sharp at any size; where it turns edge-on it folds to a bright
// line, and light pools inside it in slow travelling hot spots. Sheets in front
// bend the ones behind like a lens. The glass flows while Wink works, and a
// reply blooms light out from its bubble.
import { flowScene } from "./flow";

const PERIOD = 120;
const BLOOM = 3.2;

// The loop's colour every 30 degrees, clockwise from the right as the screen sees it (y down), sampled round the wallpaper's ring.
const RING = ["#3cc4b0", "#3a95e8", "#4b70f2", "#6f5ff0", "#b35ad8", "#f2a043", "#ff8746", "#ee6aa6", "#9b5ce0", "#ffab3a", "#c3cf4e", "#72d28c"];

// A wave round the loop: [amount, per turn, phase, speed]. Speeds are whole turns per period, so the loop comes back to where it began.
type Wave = [number, number, number, number];
// One sheet: its loop radius (1 is the loop), the waves that bend it, its half width as a share of the short side and the wave that swells it,
// its twist in whole turns per loop, where its light pools, and how much light it carries.
type Sheet = { r: number; bend: Wave[]; fold: [number, number, number, number]; w: number; swell: Wave; twist: Wave; pool: Wave; gain: number };
const SHEETS: Sheet[] = [
  // The great sheet: broad over the top and down the left, where it folds.
  { r: 0.9, bend: [[0.12, 1, 3.6, 1], [0.1, 2, 2.0, -2], [0.035, 3, 4.1, 3]], fold: [-0.22, 3.3, 6, 1], w: 0.1, swell: [0.065, 1, 2.6, 1], twist: [0.5, 1, 0.5, 2], pool: [1, 1, 3.4, 1], gain: 1.0 },
  { r: 1.0, bend: [[0.1, 1, 0.9, -1], [0.12, 2, 0.4, 2], [0.03, 4, 1.0, -3]], fold: [0.12, -1.2, 4, -1], w: 0.055, swell: [0.035, 2, 0.3, -1], twist: [0.5, 2, 2.1, -2], pool: [1, 2, 1.0, -2], gain: 0.85 },
  { r: 0.84, bend: [[0.1, 1, 5.2, 2], [0.07, 3, 1.4, -1], [0.025, 5, 0.3, 2]], fold: [-0.15, 1.9, 8, 2], w: 0.03, swell: [0.018, 1, 3.0, 2], twist: [0.4, 1, 4.0, 3], pool: [1, 1, 0.2, 2], gain: 0.8 },
  // A wide faint veil, mostly off the edges.
  { r: 1.12, bend: [[0.1, 2, 3.3, 1], [0.05, 3, 5.0, -2]], fold: [0.1, 0.4, 3, 1], w: 0.14, swell: [0.05, 1, 5.1, -1], twist: [0.6, 1, 1.2, 1], pool: [1, 1, 4.4, -1], gain: 0.35 },
  // A thin strand that catches the light in places.
  { r: 0.97, bend: [[0.08, 2, 1.1, -1], [0.04, 3, 2.8, 2], [0.06, 1, 0.7, 1]], fold: [-0.12, 4.4, 10, -1], w: 0.009, swell: [0.004, 3, 0.9, 2], twist: [0.3, 3, 0.2, -3], pool: [1, 2, 2.2, 3], gain: 0.9 },
];

const lin = (h: string) => [1, 3, 5].map((i) => (parseInt(h.slice(i, i + 2), 16) / 255) ** 2.2);
const f = (n: number) => (Number.isInteger(n) ? `${n}.0` : String(+n.toFixed(5)));
const v3 = (c: number[]) => `vec3(${c.map(f).join(", ")})`;
const sum = (terms: string[]) => terms.join(" + ").replaceAll("+ -", "- ");
const arg = ([, n, p, s]: Wave) => `${f(n)} * th + ${f(p)} + ${f(s)} * wt`;

// A soft blend of the ring's colours by direction: each pulls within about 20 degrees of its own.
const RING_GLSL = RING.map((h, i) => {
  const a = (i * Math.PI) / 6;
  return `w = exp(11.5 * (dot(cs, vec2(${f(Math.cos(a))}, ${f(Math.sin(a))})) - 1.0)); acc += w * ${v3(lin(h))}; n += w;`;
}).join("\n  ");

// A fold is a bulge in or out of the loop around one angle, drifting with the flow: exp(k (cos(th - c) - 1)) and its slope.
const SHEET_GLSL = SHEETS.map(({ r, bend, fold: [fa, fc, fk, fs], w, swell, twist, pool, gain }, i) => `  fd = th - ${f(fc)} - ${f(fs)} * wt;
  fe = exp(${f(fk)} * (cos(fd) - 1.0));
  R = ${sum([f(r), ...bend.map((x) => `${f(x[0])} * sin(${arg(x)})`), `${f(fa)} * fe`])};
  dR = ${sum([...bend.map((x) => `${f(x[0] * x[1])} * cos(${arg(x)})`), `${f(-fa * fk)} * sin(fd) * fe`])};
  hw = S * (${f(w)} + ${f(swell[0])} * sin(${arg(swell)}));
  tw = ${arg(twist)} + ${f(twist[0])} * sin(2.0 * th + ${f(i * 1.7)});
  lit = 0.5 + 0.5 * sin(${arg(pool)});
  light += sheet(r + bend / L, R, dR, hw, cos(tw), th, ${f(gain)}, lit * lit * lit * lit, ${f(i * 2.3)}, bend);`).join("\n");

const FRAG = `
precision highp float;
uniform vec2 uSize, uBuf;
uniform float uT, uFlow, uLaneX, uLaneW;
uniform vec3 uBloom;
const float TAU = 6.2831853;
// This pixel round the loop: its direction, the loop's half axes in px, one device pixel in css px, and the flow's angle.
vec2 cs, ax;
float dpx, wt;
float h12(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
vec3 ring() {
  vec3 acc = vec3(0.0);
  float n = 0.0, w;
  ${RING_GLSL}
  return acc / n;
}
// A sheet of glass round the loop at radius R (dR its slope), hw its half width in px and f the cosine of its twist: light, in linear terms.
// r is this pixel's radius, hot how much light pools here, seed sets its own caustics; bend gathers how far the glass in front shifts what is behind.
vec3 sheet(float r, float R, float dR, float hw, float f, float th, float gain, float hot, float seed, inout float bend) {
  vec2 T = vec2(dR * ax.x * cs.x - R * ax.x * cs.y, dR * ax.y * cs.y + R * ax.y * cs.x);
  float d = (r - R) * R * ax.x * ax.y / length(T);
  float af = abs(f);
  float h = hw * af + 0.4 * dpx;
  float e = abs(d) - h;
  float inside = clamp(0.5 - e / dpx, 0.0, 1.0);
  float v = clamp(d / h, -1.0, 1.0);
  // Across the lit face, -1 to 1: it keeps its side as the sheet turns. Turned away, the eye looks through more glass.
  float s = f < 0.0 ? -v : v;
  float deep = min(1.0 / max(af, 0.02), 8.0);
  // Fine streaks along the glass and caustics drifting through it, once the sheet is wide enough to draw them.
  float drawn = smoothstep(8.0 * dpx, 24.0 * dpx, h);
  float streak = 0.5 + 0.5 * sin(v * 26.0 + 3.0 * sin(th * 5.0 + v * 2.0 + seed));
  // Light caustics: bright threads the curved glass focuses, running along it and wandering across as it flows.
  float cx = sin(v * 8.0 + 2.2 * sin(th * 6.0 + wt * 3.0 + seed) + 0.8 * sin(th * 13.0 - wt * 2.0 + seed * 1.7));
  float caustic = exp(-cx * cx * 50.0);
  float band = exp(-(s - 0.62) * (s - 0.62) * 22.0);
  // A fine glint inside the lit edge, where a curved sheet would catch the light.
  float gx = (s - 0.84) * h / (0.9 * dpx + 0.012 * h);
  float glint = exp(-gx * gx) * (0.4 + 0.6 * (1.0 - af));
  float body = (0.011 + 0.012 * deep) * (0.25 + 0.75 * smoothstep(-1.0, 1.0, s)) + 0.075 * band;
  body *= (1.0 + drawn * (streak - 0.5) * 0.45) * (1.0 + 5.0 * hot * (1.0 - 0.6 * v * v));
  body = inside * (body + glint * (0.12 + 0.3 * hot) + caustic * drawn * (1.0 - v * v) * (0.01 + 0.3 * hot));
  // The edges, split a hair like a prism, brightest where the sheet turns edge-on.
  vec3 e3 = e + vec3(0.8, 0.0, -0.8) * dpx;
  vec3 rim = exp(-e3 * e3 / (1.2 * dpx * dpx)) * (0.35 + 0.65 * smoothstep(-0.3, 0.3, s)) * (0.6 + 0.9 * (1.0 - af)) * (1.0 + hot);
  float o = max(e, 0.0);
  float glow = exp(-o / (3.0 + 3.0 * dpx)) * 0.045 + exp(-o / (0.045 * ax.y)) * (0.006 + 0.035 * hot);
  // Thin film: the colour slides as the sheet thins and turns.
  vec3 film = 0.5 + 0.5 * cos(TAU * (0.2 * sin(th + 1.3) + 0.16 * v + 0.04 * deep + vec3(0.0, 0.33, 0.67)) + 3.0 * wt);
  // Soft refraction: the sheet works as a lens, its pull easing to nothing at its edges.
  bend += inside * v * (1.0 - v * v) * (1.0 - v * v) * h * 0.5;
  return gain * ((body + glow) * mix(vec3(1.0), film * 1.6, 0.15) + rim * mix(vec3(1.0), film * 1.6, 0.4));
}
void main() {
  vec2 px = vec2(gl_FragCoord.x, uBuf.y - gl_FragCoord.y) * (uSize / uBuf);
  dpx = uSize.x / uBuf.x;
  float S = min(uSize.x, uSize.y);
  ax = vec2(0.46 * uSize.x, 0.44 * uSize.y);
  vec2 q = (px - vec2(0.5, 0.5) * uSize) / ax;
  float r = max(length(q), 0.0001);
  cs = q / r;
  float th = atan(cs.y, cs.x);
  float L = length(cs * ax);
  wt = uT * TAU / ${f(PERIOD)};
  float bend = 0.0, R, dR, hw, tw, lit, fd, fe;
  vec3 light = vec3(0.0);
${SHEET_GLSL}
  vec3 tint = ring();
  vec3 col = tint * light;
  // The ground: near black, a breath of violet toward the top left.
  vec2 uv = px / uSize;
  col += vec3(0.0016, 0.0012, 0.0036) + vec3(0.0024, 0.0006, 0.004) * (1.0 - smoothstep(0.0, 0.9, length(uv - vec2(0.1, 0.05))));
  // A reply's bloom: light swells from its bubble and runs out along the glass.
  if (uBloom.z >= 0.0) {
    float age = uBloom.z;
    float dist = length(px - uBloom.xy);
    float env = smoothstep(0.0, 0.3, age) * (1.0 - smoothstep(1.0, ${f(BLOOM)}, age));
    float front = 60.0 + age * 0.55 * S;
    float spread = 0.08 * S + 0.1 * S * age;
    float wave = exp(-(dist - front) * (dist - front) / (spread * spread));
    float near = exp(-dist / (0.18 * S + 0.12 * S * age));
    col *= 1.0 + env * (2.2 * wave + 1.2 * near);
    // A soft violet haze round the reply and a faint ring of light running out from it; one colour, so it never takes the ring's hues to a point.
    col += vec3(0.5, 0.42, 0.85) * env * (0.03 * near + 0.008 * wave);
  }
  // Filmic: bright overlaps roll off instead of clipping, then to the screen's sRGB.
  col = 1.0 - exp(-col * 1.25);
  col = pow(col, vec3(1.0 / 2.2));
  // The chat column, easing out far past its edges so the dim leaves no seam: dimmed, its brights held down so text keeps its contrast.
  float lane = 1.0 - smoothstep(uLaneW - 80.0, uLaneW + 280.0, abs(px.x - uLaneX));
  col *= mix(1.0, uSize.x > uSize.y ? 0.55 : 0.65, lane);
  col /= 1.0 + 1.8 * dot(col, vec3(0.3, 0.5, 0.2)) * lane;
  col *= 1.0 - 0.5 * (1.0 - smoothstep(16.0, 110.0, px.y));
  // On a phone the newest message lands just above the composer: keep the glass down there quiet.
  if (uSize.x < uSize.y) col *= 1.0 - 0.6 * smoothstep(0.6 * uSize.y, 0.82 * uSize.y, px.y);
  vec2 vq = (uv - vec2(0.5, 0.5)) * vec2(uSize.x / uSize.y, 1.0);
  col *= 1.0 - 0.2 * smoothstep(0.55, 1.35, length(vq));
  // Dither below one step of 8 bits, still from frame to frame, so the dark gradients never band.
  col += (h12(gl_FragCoord.xy) + h12(gl_FragCoord.yx + 19.19) - 1.0) / 255.0;
  gl_FragColor = vec4(col, 1.0);
}`;

export default flowScene({ frag: FRAG, colors: {}, period: PERIOD, sharp: true, bloom: BLOOM });
