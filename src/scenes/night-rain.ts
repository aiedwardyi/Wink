import { flowScene } from "./flow";
import tallUrl from "./plates/night-rain-street-tall.webp";
import wideUrl from "./plates/night-rain-street-wide.webp";

const PERIOD = 60;
const BLOOM = 2.4;

// Plate px. A box is [x, y, half width, half height]; signs and their light on the stones run pink, teal, purple, red.
const STREETS = {
  wide: {
    url: wideUrl, w: 1536, h: 1024, x: 690, y: 430,
    signs: [522, 325, 45, 130, 741, 381, 28, 73, 747, 540, 30, 70, 1380, 301, 38, 49],
    wet: [745, 905, 45, 125, 1092, 890, 22, 140, 967, 825, 33, 110, 1160, 870, 45, 160],
    crown: [1087, 105, 150, 95],
    beam: [1313, 130, 80],
    vanish: [1130, 688, 1180],
    steam: [[984, 72, 22, 30], [1022, 38, 26, 34], [1080, 8, 40, 42], [1160, 18, 66, 46], [1228, 42, 62, 62], [900, 235, 32, 42], [925, 190, 42, 48], [955, 150, 52, 52], [275, 580, 46, 52], [388, 610, 50, 66], [590, 578, 48, 46], [622, 612, 58, 48], [682, 645, 62, 62], [706, 702, 46, 58], [1440, 790, 42, 62], [1430, 842, 46, 34], [1532, 825, 26, 42]],
    lamps: [[105, 185, 100, 125], [110, 497, 125, 135], [192, 440, 46, 46], [340, 541, 66, 40], [365, 558, 30, 34], [422, 568, 50, 44], [595, 692, 58, 46], [1360, 402, 90, 96], [1225, 596, 36, 40], [1283, 612, 26, 28], [1062, 635, 26, 28], [972, 600, 24, 26], [917, 621, 34, 40]],
    road: [994, 722, 1222, 722, 1228, 756, 1247, 799, 1311, 838, 1417, 877, 1536, 921, 1536, 1024, 400, 1024, 700, 892, 757, 862, 735, 835, 767, 799],
    air: [620, 0, 1388, 0, 1385, 60, 1365, 130, 1330, 235, 1330, 360, 1335, 420, 1300, 480, 1300, 560, 1240, 700, 1225, 712, 1000, 712, 960, 640, 870, 590, 790, 560, 790, 470, 775, 300, 700, 300, 690, 200, 640, 150],
  },
  tall: {
    url: tallUrl, w: 1024, h: 1536, x: 452, y: 736,
    signs: [308, 645, 38, 106, 414, 682, 23, 58, 427, 804, 26, 60, 930, 612, 30, 46],
    wet: [312, 1370, 60, 180, 668, 1250, 38, 290, 572, 1165, 34, 190, 692, 1050, 14, 110],
    crown: [655, 320, 150, 100],
    beam: [905, 229, 150],
    vanish: [680, 930, 1797],
    steam: [[552, 285, 26, 36], [578, 235, 38, 54], [650, 210, 52, 74], [735, 205, 62, 74], [690, 150, 60, 60], [790, 85, 72, 72], [860, 30, 90, 50], [776, 285, 26, 40], [452, 445, 40, 50], [462, 375, 48, 50], [520, 400, 44, 50], [205, 900, 34, 46], [255, 935, 44, 56], [415, 895, 34, 44], [445, 945, 48, 50], [482, 985, 38, 40], [918, 1040, 44, 58], [1012, 1090, 34, 40]],
    lamps: [[83, 556, 88, 100], [101, 834, 96, 106], [160, 796, 36, 36], [256, 870, 46, 30], [276, 884, 24, 28], [317, 887, 38, 34], [434, 985, 46, 36], [867, 725, 72, 76], [807, 820, 44, 50], [774, 875, 28, 32], [636, 890, 22, 26], [523, 885, 28, 30]],
    road: [625, 985, 755, 975, 759, 1005, 768, 1036, 831, 1084, 937, 1127, 1024, 1180, 1024, 1536, 0, 1536, 0, 1277, 275, 1202, 437, 1162, 537, 1127, 560, 1102, 544, 1077, 514, 1052, 550, 1021],
    air: [0, 0, 1024, 0, 1024, 260, 985, 270, 960, 330, 930, 420, 900, 480, 895, 560, 895, 680, 850, 700, 840, 760, 830, 960, 755, 975, 625, 985, 590, 930, 540, 840, 470, 800, 440, 700, 440, 600, 395, 600, 390, 530, 345, 500, 270, 440, 0, 420],
  },
};
type View = keyof typeof STREETS;

const plates: Partial<Record<View, ImageBitmap>> = {};
const asked = new Set<View>();
const wanted = (w: number, h: number): View => (w < h ? "tall" : "wide");
// A turned phone keeps the street it has until the other one is here.
const shown = (w: number, h: number): View => {
  const view = wanted(w, h);
  const other = view === "tall" ? "wide" : "tall";
  return !plates[view] && plates[other] ? other : view;
};

async function load(view: View) {
  if (asked.has(view) || !("WebGLRenderingContext" in globalThis)) return;
  asked.add(view);
  try {
    plates[view] = await createImageBitmap(await (await fetch(STREETS[view].url)).blob());
    // flow repaints when the layer's content box changes; the canvas is laid over the padding, so nothing moves.
    for (const layer of document.querySelectorAll<HTMLElement>("[data-chat-scene], [data-mini-scene]")) layer.style.padding = layer.style.padding ? "" : "1px";
  } catch {
    asked.delete(view);
    addEventListener("online", () => void load(view), { once: true });
  }
}
// The first paint is synchronous, including when the picker starts all its tiles together.
await load(wanted(innerWidth, innerHeight));

// Covers the layer around the guests and the tower, which stand left of the middle.
function fit(w: number, h: number) {
  const street = STREETS[shown(w, h)];
  const k = Math.max(w / street.w, h / street.h);
  const from = (middle: number, size: number, view: number) => Math.min(Math.max(middle - view / 2, 0), size - view);
  return { street, k, x: from(street.x, street.w, w / k), y: from(street.y, street.h, h / k) };
}

function paint(g: CanvasRenderingContext2D, w: number, h: number) {
  const { street, k, x, y } = fit(w, h);
  const plate = plates[shown(w, h)];
  if (!plate) {
    g.fillStyle = "#0a0b1a";
    g.fillRect(0, 0, w, h);
    return;
  }
  g.imageSmoothingQuality = "high";
  g.drawImage(plate, -x * k, -y * k, street.w * k, street.h * k);
}

// Red: steam. Green: warm lamps. Blue: half for the open air behind the houses, full for the wet road.
function masks(w: number, h: number) {
  const { street } = fit(w, h);
  const canvas = document.createElement("canvas");
  canvas.width = street.w / 4;
  canvas.height = street.h / 4;
  const g = canvas.getContext("2d");
  if (!g) return null;
  g.scale(0.25, 0.25);
  g.fillRect(0, 0, street.w, street.h);
  for (const [color, points] of [["#000080", street.air], ["#0000ff", street.road]] as const) {
    g.fillStyle = color;
    g.beginPath();
    for (let i = 0; i < points.length; i += 2) g.lineTo(points[i], points[i + 1]);
    g.fill();
  }
  g.globalCompositeOperation = "lighter";
  for (const [color, spots] of [["#ff0000", street.steam], ["#00ff00", street.lamps]] as const) {
    for (const [x, y, rx, ry] of spots) {
      g.save();
      g.translate(x, y);
      g.scale(rx, ry);
      const fade = g.createRadialGradient(0, 0, 0, 0, 0, 1);
      fade.addColorStop(0, color);
      fade.addColorStop(1, "#000000");
      g.fillStyle = fade;
      g.fillRect(-1, -1, 2, 2);
      g.restore();
    }
  }
  return g.getImageData(0, 0, canvas.width, canvas.height);
}

const FRAG = `
precision highp float;
uniform vec2 uSize, uBuf, uPlate;
uniform float uT, uFlow, uLaneX, uLaneW, uOut[4];
uniform sampler2D uTex, uTex2;
uniform vec3 uRain, uHaze, uNight, uBloom, uFit, uBeam, uVanish;
uniform vec4 uSigns[4], uWet[4], uCrown;
const float TAU = 6.2831853;
float phase(float turns) { return fract(uT * turns / ${PERIOD}.0); }
float h12(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
float n2(vec2 p, float per) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float y0 = mod(i.y, per), y1 = mod(i.y + 1.0, per);
  return mix(mix(h12(vec2(i.x, y0)), h12(vec2(i.x + 1.0, y0)), f.x), mix(h12(vec2(i.x, y1)), h12(vec2(i.x + 1.0, y1)), f.x), f.y);
}
vec3 tex(vec2 px) { return texture2D(uTex, px / uSize).rgb; }
float beside(vec2 p, vec4 box, float soft) { vec2 d = max(abs(p - box.xy) - box.zw, 0.0) / soft; return exp(-dot(d, d)); }
// Columns cw wide; a drop falls n cells of len in one loop, as straight as the painted rain.
float rain(vec2 p, float cw, float len, float n, float thick, float seed) {
  float x = (p.x - p.y * 0.05) / cw;
  float column = floor(x);
  float y = p.y / len - uT * n / ${PERIOD}.0 + h12(vec2(column, seed)) * 37.0;
  float h = h12(vec2(column, mod(floor(y), n) + seed * 7.0));
  float tail = 0.3 + 0.6 * fract(h * 17.0);
  float fall = fract(y);
  float streak = smoothstep(0.0, tail * 0.7, fall) * (1.0 - smoothstep(tail * 0.86, tail, fall));
  float off = abs(fract(x) - 0.2 - 0.6 * fract(h * 7.9)) * cw;
  return streak * (1.0 - smoothstep(0.0, thick, off)) * step(0.35, h) * (0.35 + 0.65 * h * h);
}
void main() {
  vec2 px = vec2(gl_FragCoord.x, uBuf.y - gl_FragCoord.y) * (uSize / uBuf);
  vec2 p = uFit.xy + px * uFit.z;
  vec3 col = tex(px);
  if (uFlow > 0.0) {
    vec3 mask = texture2D(uTex2, p / uPlate).rgb;
    float road = clamp(mask.b * 2.0 - 1.0, 0.0, 1.0);
    float air = 1.0 - abs(mask.b * 2.0 - 1.0);

    vec2 look = px;
    float puff = smoothstep(0.0, 0.6, mask.r);
    float curl = 0.0, fine = 0.0;
    if (mask.r > 0.0) {
      vec2 q = p / vec2(44.0, 56.0);
      float slow = n2(q * 0.6 + vec2(0.0, phase(1.0) * 16.0), 16.0);
      curl = n2(q + vec2(slow * 1.7, phase(2.0) * 16.0), 16.0);
      fine = n2(q * 2.3 + vec2(curl * 1.4, phase(5.0) * 16.0), 16.0);
      // Only steam in front of open sky is carried along: anywhere else the wall behind it would bend.
      vec2 drift = vec2(10.0 + 26.0 * (curl - 0.5), -34.0 - 14.0 * fine) * puff * air * uFlow / uFit.z;
      float turn = phase(13.0), next = fract(turn + 0.5);
      vec2 from = px - drift * (turn - 0.5), to = px - drift * (next - 0.5);
      col = mix(tex(from), tex(to), abs(turn * 2.0 - 1.0));
    }
    vec2 d = p - uBeam.xy;
    float reach = dot(d, vec2(-0.72, 0.694));
    if (reach > 3.0 && reach < uBeam.z) {
      float cone = 1.0 - smoothstep(0.55, 1.0, abs(dot(d, vec2(0.694, 0.72))) / reach);
      float swing = 0.13 * sin(TAU * phase(7.0)) + 0.05 * sin(TAU * phase(17.0));
      look += vec2(-d.y, d.x) * swing * uFlow * cone * smoothstep(3.0, 16.0, reach) * (1.0 - smoothstep(0.55 * uBeam.z, uBeam.z, reach)) / uFit.z;
      col = tex(look);
    }
    // The painted streaks hang still, so they fade out of the open air while the rain falls.
    if (air > 0.0 && puff < 1.0) {
      vec2 e = vec2(2.6 / uFit.z, 0.0);
      col -= clamp(col - max(tex(look - e), tex(look + e)), 0.0, 0.13) * air * (1.0 - puff) * uFlow;
    }

    float pink = smoothstep(0.0, 0.08, col.b - col.g) * smoothstep(0.02, 0.15, col.r - col.g);
    float teal = smoothstep(0.02, 0.16, min(col.g, col.b) - col.r);
    float lost = 0.0;
    for (int i = 0; i < 4; i++) lost = max(lost, uOut[i] * (i == 1 ? teal : pink) * max(beside(p, uSigns[i], 60.0), 0.75 * road * beside(p, uWet[i], 14.0)));
    col *= 1.0 - 0.82 * lost * uFlow;

    float breath = 0.6 * sin(TAU * phase(11.0) + p.x * 0.021 + p.y * 0.013) + 0.4 * sin(TAU * phase(19.0) - p.x * 0.034);
    col *= 1.0 + 0.26 * mask.g * breath * uFlow;

    vec2 c = (p - uCrown.xy) / uCrown.zw;
    float swell = 0.45 - 0.6 * cos(TAU * phase(8.0));
    float lit = exp(-dot(c, c)) * smoothstep(0.03, 0.25, col.g - col.r);
    col += (col * 0.6 + vec3(0.0, 0.07, 0.04)) * lit * swell * uFlow;

    // It thins out down to what is behind it, never darker.
    float billow = (curl * 0.62 + fine * 0.38 - 0.5) * puff * uFlow;
    col += (col + 0.03) * (max(billow, 0.0) * 1.5 + min(billow, 0.0) * smoothstep(0.3, 0.6, max(col.r, col.g)));

    if (road > 0.0) {
      float z = max(p.y - uVanish.y, 12.0);
      float s = z / uVanish.z;
      vec2 g = vec2((p.x - uVanish.x) / z, uVanish.z / z);
      float glow = max(max(col.r, col.g), col.b);
      float film = n2(vec2(g.x * 13.0, 38.0 * log(z) + phase(3.0) * 64.0), 64.0) + n2(vec2(g.x * 29.0, 83.0 * log(z) - phase(4.0) * 128.0), 128.0) - 1.0;
      float wet = smoothstep(0.1, 0.5, glow) * smoothstep(20.0, 90.0, z) * road * uFlow;
      col *= 1.0 + (0.5 * film + 0.3 * smoothstep(0.4, 0.8, film)) * wet;

      vec2 cell = floor(g / 0.13);
      float id = h12(cell + 0.5);
      float turns = floor(34.0 + 50.0 * h12(cell + 2.0));
      float beat = id * 9.0 + uT * turns / ${PERIOD}.0;
      vec2 key = cell + mod(floor(beat), turns) * 3.7;
      float age = fract(beat);
      vec2 q = (g - (cell + 0.25 + 0.5 * vec2(h12(key + 4.1), h12(key + 7.3))) * 0.13) * vec2(z, s * z);
      vec2 u = q / vec2(1.0, s);
      float e = max(length(u), 0.001);
      float ripple = abs(e - sqrt(age) * z * (0.03 + 0.045 * id)) * e / max(length(u / vec2(1.0, s)), 0.001);
      float ring = (1.0 - smoothstep(0.35, 1.5, ripple)) * (1.0 - age) * (1.0 - age) + exp(-dot(q, q) * 0.5) * (1.0 - smoothstep(0.0, 0.16, age));
      col += (col * 1.1 + uRain * 0.2) * ring * step(0.4, h12(key + 1.3)) * smoothstep(24.0, 110.0, z) * road * uFlow;
    }

    vec2 r = px / max(1.0 / uFit.z, 0.62);
    float drops = rain(r, 6.0, 50.0, 600.0, 0.8, 1.0) * 0.34 * air + rain(r, 17.0, 104.0, 540.0, 1.1, 2.0) * 0.4 * (0.45 + 0.55 * air) + rain(r, 71.0, 190.0, 480.0, 2.0, 3.0) * 0.28;
    col += (uRain * 0.42 + col * 0.8) * drops * uFlow;
  }
  if (uBloom.z >= 0.0) {
    float age = uBloom.z;
    float wave = (length(px - uBloom.xy) - 275.0 * age) / (80.0 + 50.0 * age);
    col += (col * 0.56 + uHaze * 0.1) * exp(-wave * wave) * smoothstep(0.0, 0.32, age) * (1.0 - smoothstep(0.46, ${BLOOM}, age));
  }
  // Under the words only the bright spots are pressed down, as far as the ink needs for 4.5:1.
  float lane = 1.0 - smoothstep(uLaneW - 40.0, uLaneW + 100.0, abs(px.x - uLaneX));
  float light = max(dot(col * col, vec3(0.2126, 0.7152, 0.0722)), 0.0001);
  col *= mix(1.0, sqrt(0.15 * (1.0 - exp(-light / 0.15)) / light), lane);
  if (uLaneX > 0.0) col = mix(uNight, col, smoothstep(-20.0, 90.0, px.y) * (1.0 - 0.5 * lane * smoothstep(uSize.y - 190.0, uSize.y - 70.0, px.y)));
  gl_FragColor = vec4(col, 1.0);
}`;

// Seconds of the loop at which each sign stutters.
const STUTTERS = [[5, 34], [12.5, 47], [20, 54], [8.5, 27, 41]];
const dip = (age: number, at: number, span: number) => Math.max(0, 1 - Math.abs(age - at) / span);
const out = new Float32Array(4);

export default flowScene({
  frag: FRAG,
  colors: { uRain: "#a7bfee", uHaze: "#ae77da", uNight: "#0a0b1a" },
  period: PERIOD,
  bloom: BLOOM,
  backdrop: paint,
  extra: masks,
  density: (w, h) => {
    void load(wanted(w, h));
    // A size of its own makes flow paint again once the right street is here.
    return Math.min(devicePixelRatio || 1, 2, Math.sqrt(2_800_000 / (w * h))) * (plates[wanted(w, h)] ? 1 : 0.75);
  },
  uniforms: (gl, program, api) => {
    const at = (name: string) => gl.getUniformLocation(program, name);
    const [uFit, uPlate, uSigns, uWet, uCrown, uBeam, uVanish, uOut] = ["uFit", "uPlate", "uSigns", "uWet", "uCrown", "uBeam", "uVanish", "uOut"].map(at);
    let width = 0, height = 0, view: View | undefined;
    return (seconds) => {
      const w = api.layer.clientWidth, h = api.layer.clientHeight;
      if (w !== width || h !== height || view !== shown(w, h)) {
        const { street, k, x, y } = fit(w, h);
        gl.uniform3f(uFit, x, y, 1 / k);
        gl.uniform2f(uPlate, street.w, street.h);
        gl.uniform4fv(uSigns, street.signs);
        gl.uniform4fv(uWet, street.wet);
        gl.uniform4fv(uCrown, street.crown);
        gl.uniform3fv(uBeam, street.beam);
        gl.uniform3fv(uVanish, street.vanish);
        width = w;
        height = h;
        view = shown(w, h);
      }
      for (let i = 0; i < out.length; i++) {
        out[i] = 0;
        for (const start of STUTTERS[i]) out[i] += dip(seconds, start + 0.05, 0.06) + 0.7 * dip(seconds, start + 0.22, 0.05) + dip(seconds, start + 0.62, 0.16);
      }
      gl.uniform1fv(uOut, out);
    };
  },
});
