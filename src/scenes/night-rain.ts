import { flowScene } from "./flow";
import tallUrl from "./plates/night-rain-reactor-tall.webp";
import wideUrl from "./plates/night-rain-reactor-wide.webp";

const PERIOD = 60;
const BLOOM = 2.4;

// The first paint is synchronous, including when the picker starts all its tiles together.
const decode = (url: string) =>
  fetch(url)
    .then((r) => r.blob())
    .then((b) => createImageBitmap(b))
    .catch(() => null);
const [wide, tall] = "WebGLRenderingContext" in globalThis ? await Promise.all([wideUrl, tallUrl].map(decode)) : [null, null];

const CITY = {
  wide: {
    w: 1536, h: 1024, minAspect: 1.45, maxAspect: 1.85,
    clouds: [[452, 85, 263, 154], [1108, 174, 234, 192]],
    stacks: [[553, 475, 34, 207], [647, 282, -13, 265], [939, 309, -22, 190], [1020, 438, 10, 176]],
    signs: [[32, 469, 75, 189], [262, 687, 53, 96], [458, 438, 36, 95], [1157, 673, 38, 110], [1334, 658, 56, 78], [1476, 473, 98, 265]],
  },
  tall: {
    w: 1024, h: 1536, minAspect: 0.621, maxAspect: 0.84,
    clouds: [[143, 242, 165, 187], [317, 382, 123, 190], [709, 171, 203, 161]],
    stacks: [[263, 449, -28, 197], [335, 520, 8, 126], [423, 425, -9, 202], [631, 442, 15, 246], [765, 391, 34, 148]],
    signs: [[105, 994, 65, 163], [219, 1032, 39, 200], [767, 1070, 32, 100], [884, 990, 53, 182], [923, 595, 33, 190]],
  },
};

function paint(g: CanvasRenderingContext2D, w: number, h: number) {
  const plate = w < h ? tall : wide;
  if (!plate) {
    g.fillStyle = "#0a0b1a";
    g.fillRect(0, 0, w, h);
    return;
  }
  const city = w < h ? CITY.tall : CITY.wide;
  const top = w < h && h > 360 ? h * 0.055 : 0;
  const width = Math.max(w, (h - top) * city.minAspect);
  const height = Math.max(h - top, w / city.maxAspect);
  g.imageSmoothingQuality = "high";
  g.drawImage(plate, (w - width) / 2, (h + top - height) / 2, width, height);
}

// Keep the soft masks in plate coordinates so the narrowest phone crops them with the street.
function masks(w: number, h: number) {
  const city = w < h ? CITY.tall : CITY.wide;
  const canvas = document.createElement("canvas");
  canvas.width = city.w / 2;
  canvas.height = city.h / 2;
  const g = canvas.getContext("2d");
  if (!g) return null;
  g.scale(0.5, 0.5);
  g.fillStyle = "black";
  g.fillRect(0, 0, city.w, city.h);
  g.globalCompositeOperation = "lighter";
  const glow = (x: number, y: number, rx: number, ry: number, color: string) => {
    g.save();
    g.translate(x, y);
    g.scale(rx, ry);
    const fade = g.createRadialGradient(0, 0, 0, 0, 0, 1);
    fade.addColorStop(0, color);
    fade.addColorStop(1, "black");
    g.fillStyle = fade;
    g.fillRect(-1, -1, 2, 2);
    g.restore();
  };
  for (const [x, y, rx, ry] of city.clouds) glow(x, y, rx, ry, "#ff0000");
  for (const [x, y, dx, rise] of city.stacks) {
    for (let i = 0; i < 6; i++) {
      const t = (i + 0.5) / 6;
      glow(x + dx * t, y - rise * t, 11 + 65 * t, rise * (0.12 + 0.24 * t), "#009900");
    }
  }
  for (const [x, y, rx, ry] of city.signs) {
    glow(x, y, rx, ry, "#0000ff");
    glow(x, city.h * 0.96, rx * 1.3, city.h * 0.12, "#000085");
  }
  return g.getImageData(0, 0, canvas.width, canvas.height);
}

const FRAG = `
precision highp float;
uniform vec2 uSize, uBuf;
uniform float uT, uFlow, uLaneX, uLaneW;
uniform sampler2D uTex, uTex2;
uniform vec3 uRain, uHaze, uBloom;
const float TAU = 6.2831853;
float phase(float turns) { return fract(uT * turns / ${PERIOD}.0); }
float h12(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
float n2(vec2 p, float per) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float x0 = mod(i.x, per), x1 = mod(i.x + 1.0, per);
  float y0 = mod(i.y, per), y1 = mod(i.y + 1.0, per);
  return mix(mix(h12(vec2(x0, y0)), h12(vec2(x1, y0)), f.x), mix(h12(vec2(x0, y1)), h12(vec2(x1, y1)), f.x), f.y);
}
// Open up the reflections above the composer without cropping the crown.
vec2 streetView(vec2 px) {
  float y = px.y / uSize.y;
  float lift = uSize.x < uSize.y ? 0.108 * smoothstep(0.074, 0.49, y) : 0.102 * smoothstep(0.155, 0.67, y);
  px.y += lift * uSize.y * (1.0 - smoothstep(0.67, 1.0, y));
  return px;
}
vec3 tex(vec2 px) { return texture2D(uTex, streetView(px) / uSize).rgb; }
float pulse(float t, float peak, float span) { return 1.0 - smoothstep(0.0, span, abs(t - peak)); }
float rain(vec2 px, float cw, float len, float n, float thick, float seed, float slant) {
  vec2 p = vec2(px.x + (px.y - 0.5 * uSize.y) * slant, px.y);
  float c = floor(p.x / cw);
  float hc = h12(vec2(c, seed));
  float y = p.y / len - uT * n / ${PERIOD}.0 + hc * 37.0;
  float cell = floor(y);
  float hr = h12(vec2(c, mod(cell, n) + seed * 7.0));
  if (hr < 0.32) return 0.0;
  float fy = fract(y);
  float drift = (fract(hr * 31.0) - 0.5) * 0.54 * (fy - 0.45);
  float x = abs(fract(p.x / cw) - 0.24 - 0.52 * fract(hr * 7.9) + drift) * cw;
  float lk = fract(hr * 13.7);
  float tail = 0.09 + 0.37 * lk * lk;
  float streak = smoothstep(0.0, 0.12, fy) * (1.0 - smoothstep(tail, tail + 0.1 + 0.3 * lk, fy));
  float width = min(0.10 * cw, thick * (0.56 + 0.64 * fract(hr * 9.1)));
  return streak * (1.0 - smoothstep(0.0, width, x)) * (0.25 + 0.75 * hr * hr);
}
vec3 closeRain(vec2 px, vec3 col, float gust) {
  float span = clamp(uSize.y * 0.24, 125.0, 280.0);
  vec2 p = vec2(px.x + (px.y - 0.5 * uSize.y) * (0.08 + 1.2 * gust), px.y) / span;
  float column = floor(p.x);
  float seed = h12(vec2(column, 2.1));
  float speed = 178.0 + floor(seed * 108.0);
  p.y += seed * 19.0 - uT * speed / ${PERIOD}.0;
  vec2 cell = vec2(column, mod(floor(p.y), speed));
  float z = h12(cell + 1.5);
  vec2 center = 0.3 + 0.4 * vec2(h12(cell + 4.1), h12(cell + 9.2));
  vec2 q = (fract(p) - center) / (0.008 + 0.061 * z * z);
  q.x += (seed - 0.5) * q.y * 0.33;
  q.y *= 0.35 + 0.15 * seed;
  q.x *= 1.0 + 0.35 * q.y;
  float d = dot(q, q);
  if (d > 2.25 || z < 0.48) return vec3(0.0);
  vec2 source = px - (fract(p) - center) * span;
  vec3 glow = 0.5 * (tex(source + vec2(0.0, 0.09 * uSize.y)) + tex(source - vec2(0.0, 0.04 * uSize.y)));
  vec3 signLight = mix(vec3(0.95, 0.14, 0.61), vec3(1.0, 0.47, 0.08), step(0.5 * uSize.x, source.x));
  float wall = smoothstep(0.33, 0.61, px.y / uSize.y);
  vec3 tint = glow + 0.62 * col + wall * signLight * (col.r + glow.r);
  float edge = exp(-2.3 * d);
  return ((0.165 - 0.11 * wall) * uRain + tint * 1.56) * (0.8 + 0.33 * q.y) * edge * z;
}
// Keep the splash upright even where the puddle projection skews the outer rings.
vec3 impact(vec2 px) {
  float scale = clamp(uSize.y / 900.0, 0.72, 1.8);
  vec2 tile = scale * vec2(112.0, 51.0);
  vec2 cell = floor(px / tile);
  float id = h12(cell + 12.1);
  float age = fract(h12(cell + 8.7) + uT * floor(38.0 + 57.0 * id) / ${PERIOD}.0);
  if (age > 0.65 || id < 0.22) return vec3(0.0);
  vec2 center = tile * (cell + 0.26 + 0.48 * vec2(h12(cell + 1.1), h12(cell + 3.2)));
  vec2 d = (px - center) / scale;
  float arc = clamp(2.72 * age, 0.0, 1.0);
  float rise = 4.0 * arc * (1.0 - arc) * (6.0 + 8.2 * id);
  float spray = 0.0;
  for (int i = 0; i < 5; i++) {
    float seed = h12(cell + float(i) + 7.6);
    vec2 bead = d - vec2((float(i) - 2.0) * (0.99 + arc * (5.5 + 3.0 * seed)), -(0.45 + 0.55 * seed) * rise);
    spray += (0.24 + seed * 0.76) * exp(-dot(bead, bead * vec2(0.48, 0.21)) * (0.68 + id));
  }
  vec2 q = d * vec2(1.0, 3.8 + id);
  float ripple = abs(length(q) - sqrt(age) * (12.0 + 13.0 * id));
  float rim = (1.0 - smoothstep(0.3, 3.9, ripple)) * (1.0 - smoothstep(0.11, 0.65, age));
  float glint = smoothstep(0.01, 0.084, age) * (1.0 - smoothstep(0.20, 0.367, age));
  vec3 tint = tex(center) + tex(center + vec2(0.0, 10.0) * scale);
  vec3 source = mix(vec3(1.0, 0.25, 0.65), vec3(1.0, 0.61, 0.24), step(0.5 * uSize.x, center.x));
  tint = 0.93 * tint + 0.48 * source;
  float arcLight = smoothstep(-0.5, 0.99, sin(q.x * 0.36 + id));
  return (0.29 * uRain + tint) * spray * glint + (tint + 0.07 * uRain) * rim * arcLight;
}
void main() {
  vec2 px = vec2(gl_FragCoord.x, uBuf.y - gl_FragCoord.y) * (uSize / uBuf);
  vec2 uv = px / uSize;
  bool tall = uSize.x < uSize.y;
  vec2 size = tall ? vec2(${CITY.tall.w}.0, ${CITY.tall.h}.0) : vec2(${CITY.wide.w}.0, ${CITY.wide.h}.0);
  vec2 aspect = tall ? vec2(${CITY.tall.minAspect}, ${CITY.tall.maxAspect}) : vec2(${CITY.wide.minAspect}, ${CITY.wide.maxAspect});
  vec2 top = vec2(0.0, tall && uSize.y > 360.0 ? uSize.y * 0.055 : 0.0);
  vec2 view = uSize - top;
  vec2 scale = max(view, view.yx * vec2(aspect.x, 1.0 / aspect.y)) / size;
  vec2 p = (streetView(px) - top - 0.5 * view) / scale + 0.5 * size;
  vec2 street = (p - (tall ? vec2(514.0, 1295.0) : vec2(773.0, 864.0))) * scale;
  float lane = 1.0 - smoothstep(uLaneW - 40.0, uLaneW + 235.0, abs(px.x - uLaneX));
  float K = 0.11 * size.y * scale.y;
  float l = max(street.y / (1.6 * K), 0.02);
  float t = uT;
  vec2 look = px;
  float ring = 0.0;
  if (uFlow > 0.0 && street.y > abs(street.x) * (tall ? 0.12 : 0.08) + 0.02 * K) {
    vec2 m = vec2(street.x / (K * l), 6.0 / l);
    vec2 cell = floor(m / 0.38);
    vec2 key = mod(cell, 64.0);
    float hs = h12(key + 0.5);
    float age = fract(hs * 7.0 + t * floor(31.0 + 56.0 * h12(key + 2.0)) / ${PERIOD}.0);
    vec2 q = m - (cell + 0.2 + 0.6 * vec2(h12(key + 4.1), h12(key + 7.3))) * 0.38;
    vec2 mpp = vec2(1.0 / (K * l), 6.0 / (1.6 * K * l * l));
    vec2 qp = q / mpp;
    float big = h12(key + 6.6);
    float spread = 0.06 + 0.12 * big;
    vec2 rr = max(vec2(sqrt(age) * spread) / mpp, vec2(0.35));
    float rough = n2(vec2(m.x * 2.0, m.y * 5.0 + t * 64.0 / ${PERIOD}.0), 64.0) - 0.5;
    float fine = n2(vec2(m.x * 6.0 + 17.0, m.y * 21.0 - t * 128.0 / ${PERIOD}.0), 128.0) - 0.5;
    qp.x += (0.52 * fine + 0.26 * rough) * rr.x;
    float e = length(qp / rr);
    float dpx = length(qp) * abs(1.0 - 1.0 / max(e, 0.001));
    vec3 here = tex(px);
    float bright = dot(here, vec3(0.3, 0.5, 0.2));
    float live = step(0.62 - 0.36 * smoothstep(0.06, 0.31, bright), hs) * smoothstep(0.17, 0.67, l);
    float th = 0.45 + 0.94 * big + 1.42 * age;
    float fade = (1.0 - age) * live * (0.16 + 0.92 * smoothstep(0.42, 0.94, l)) * smoothstep(-0.39, 0.26, rough + fine);
    ring = (1.0 - smoothstep(th * 0.4, th * 1.5, dpx)) * fade;
    if (big > 0.6 && age > 0.15) {
      vec2 r2 = max(vec2((age - 0.15) * spread * 0.78) / mpp, vec2(0.5));
      float d2 = length(qp) * abs(1.0 - 1.0 / max(length(qp / r2), 0.001));
      ring += (1.0 - smoothstep(th * 0.4, th * 1.5, d2)) * fade * 0.6;
    }
    look.x += (rough * 2.6 + fine * 1.2 + ring * 3.0) * min(l, 1.2) * 1.8 * uFlow;
  }
  vec3 col = tex(look);
  vec2 core = p - (tall ? vec2(530.0, 464.0) : vec2(780.0, 338.0));
  float crown = 1.0 - smoothstep(tall ? -80.0 : -24.0, tall ? 38.0 : 64.0, core.y);
  core.y = max(0.0, abs(core.y) - (tall ? 98.0 : 50.0));
  float radius = length(core);
  float lamp = col.g;
  float beat = (0.5 - 0.5 * cos(TAU * phase(12.0))) * uFlow;
  vec3 mask = texture2D(uTex2, p / size).rgb;
  if (mask.b > 0.0) {
    vec2 halo = vec2(0.012, 0.0) * uSize.y;
    vec3 spill = tex(px - halo) + tex(px + halo) + tex(px - halo.yx) + tex(px + halo.yx);
    col += mask.b * (spill * 0.18 + col * 0.21);
  }
  if (uFlow > 0.0) {
    float flash = phase(5.0);
    float bolt = pulse(flash, 0.16, 0.025) + 0.45 * pulse(flash, 0.19, 0.012);
    bolt += 0.75 * pulse(flash, 0.68, 0.035);
    float cloud = smoothstep(0.045, 0.26, col.b);
    col += vec3(0.46, 0.31, 1.0) * mask.r * bolt * cloud * uFlow * 0.33;

    if (mask.g > 0.0) {
      vec2 smoke = p / vec2(45.0, 68.0);
      float curl = n2(smoke + vec2(0.0, phase(1.0) * 16.0), 16.0);
      float steam = n2(smoke * 2.5 + vec2(curl, phase(3.0) * 16.0), 16.0);
      vec3 light = tall ? vec3(0.78, 0.63, 1.0) : vec3(1.0, 0.79, 0.72);
      col += (light * 0.34 + col) * (curl + steam - 0.88) * mask.g * uFlow * cloud * 0.55;
    }

    float bz = phase(10.0) + (p.x > 0.5 * size.x ? 0.0 : 0.53);
    bz = fract(bz);
    float off = pulse(bz, 0.17, 0.018) + pulse(bz, 0.21, 0.012) + 0.5 * pulse(bz, 0.28, 0.034);
    col *= 1.0 - mask.b * off * uFlow * 0.85;

    float lit = exp(-radius / 36.0) * beat;
    float tube = smoothstep(0.13, 0.47, col.g - col.r);
    col += (vec3(0.005, 0.65, 0.92) * 0.15 + col * (0.24 + 0.88 * tube)) * lit;

    float fog = n2(vec2(p.x / 320.0 + phase(1.0) * 8.0, p.y / 155.0), 8.0);
    float deep = exp(-length(street * vec2(0.7, 1.4)) / (2.1 * K));
    col += uHaze * fog * deep * uFlow * 0.23;
    vec2 span = (p / size - vec2(0.5, tall ? 0.606 : 0.577)) * vec2(3.7, 8.6);
    float backlight = (1.0 - smoothstep(0.12, 1.0, length(span))) * smoothstep(0.055, 0.21, col.r);
    col += vec3(0.95, 0.51, 0.44) * backlight * uFlow * (0.11 + 0.32 * fog);
    vec2 pipes = (p / size - vec2(0.5, 0.47)) * vec2(3.7, 5.1);
    float veil = (1.0 - smoothstep(0.12, 1.0, length(pipes))) * smoothstep(0.32, 0.62, fog);
    col = mix(col, uHaze * 0.49, veil * uFlow * 0.22);

    float gust = 0.026 * sin(TAU * phase(7.0)) + 0.016 * sin(TAU * phase(13.0));
    float near = rain(px, 38.0, 124.0, 620.0, 4.5, 1.0, 0.244 + 1.5 * gust);
    float mid = rain(px, 12.0, 62.0, 900.0, 1.15, 2.0, 0.15 + 0.5 * gust);
    float far = rain(px, 5.0, 26.0, 1260.0, 0.65, 3.0, 0.055 + 0.21 * gust);
    float sweep = rain(px, 84.0, 156.0, 420.0, tall ? 5.9 : 8.1, 4.0, 0.34 + gust * 2.2);
    float foreground = tall ? smoothstep(0.06, 0.46, abs(uv.x - 0.5)) : 1.0;
    float drops = (sweep * 0.38 + near * 0.43) * foreground + mid * 0.48 + far * 0.31;
    if (drops > 0.002) {
      vec2 o = vec2(uSize.y * 0.024, 0.0);
      vec3 glow = (tex(px + o) + tex(px - o) + tex(px + o.yx) + tex(px - o.yx)) * 0.25;
      vec3 flare = mix(uRain, glow * 2.0 + col, smoothstep(0.23, 0.61, uv.y));
      col += (flare * 0.21 + col * 0.74 + glow * 2.45) * drops * uFlow * (1.0 - 0.36 * lane);
    }
    col += closeRain(px, col, gust) * uFlow * foreground * (1.0 - 0.35 * lane);
    if (ring > 0.0) {
      vec3 reflection = tex(px + vec2(0.0, 0.019 * uSize.y));
      vec3 shine = col * 1.38 + reflection * 2.26 + uRain * 0.065;
      col += shine * ring * uFlow;
    }
  }
  float skyline = 1.0 - smoothstep(0.045, 0.235, uv.y);
  if (skyline > 0.0) {
    vec2 outside = vec2(4.0 * sign(core.x), -2.0) * scale;
    float rimLight = smoothstep(0.015, 0.24, tex(px + outside).b - col.b);
    float back = exp(-abs(core.x) / 132.0) * skyline;
    col += vec3(0.52, 0.41, 0.96) * back * (0.4 * col.b + rimLight * 0.71);
  }
  if (uBloom.z >= 0.0) {
    float age = uBloom.z;
    float fade = smoothstep(0.0, 0.32, age) * (1.0 - smoothstep(0.46, ${BLOOM}, age));
    float wave = (length(px - uBloom.xy) - 275.0 * age) / (80.0 + 50.0 * age);
    col += (col * 0.56 + uHaze * 0.1) * exp(-wave * wave) * fade;
  }
  col *= 1.0 - 0.25 * smoothstep(0.36, 0.72, length(uv - 0.5));
  if (top.y > 0.0) col = mix(vec3(0.039, 0.043, 0.102), col, smoothstep(0.055, 0.092, uv.y));
  else col *= 0.65 + 0.35 * smoothstep(0.015, 0.095, uv.y);

  float sides = smoothstep(0.10, 0.43, abs(uv.x - 0.5));
  if (uFlow > 0.0 && uv.y > 0.78) {
    float nearWater = smoothstep(0.78, 0.88, uv.y);
    col += impact(px) * nearWater * uFlow * (1.52 - 1.02 * lane);
  }
  float sky = 1.0 - smoothstep(0.32, 0.65, uv.y);
  vec3 color = max(col * 1.31 - dot(col, vec3(0.07, 0.21, 0.03)), 0.0);
  color.b += sky * 0.08 * color.b;
  float neon = smoothstep(0.24, 0.85, max(max(col.r, col.g), col.b));
  float road = smoothstep(0.55, 0.84, uv.y);
  float verge = smoothstep(0.34, tall ? 0.56 : 0.72, uv.y) * sides;
  float quiet = road * (tall ? 0.52 - sides * 0.16 : 0.31);
  if (tall) quiet += (1.0 - quiet) * 0.58 * smoothstep(0.71, 0.88, uv.y);
  float rim = 1.0 - smoothstep(0.06, 0.29, abs(uv.x - 0.5));
  color *= (1.0 + neon * 0.76 + rim * 0.25) * (1.0 - (tall ? 0.45 : 0.37) * verge) * (1.0 - quiet);
  if (!tall) {
    float controls = smoothstep(175.0, 410.0, abs(px.x - uLaneX)) * smoothstep(0.30, 0.64, uv.y);
    color *= 1.0 - 0.55 * controls;
  } else {
    float controls = (1.0 - smoothstep(0.17, 0.50, uv.x)) * smoothstep(0.4, 0.57, uv.y) * (1.0 - smoothstep(0.64, 0.83, uv.y));
    color *= (1.0 - 0.68 * controls) * (1.0 - 0.21 * sky * (1.0 - sides));
  }
  float shell = 1.0 - smoothstep(18.0, 78.0, radius);
  float light = smoothstep(0.26, 0.83, lamp) * (0.65 + 0.30 * crown + 0.53 * beat);
  vec3 glow = vec3(0.0, 0.25, 0.39) * exp(-radius / 32.0) * (0.38 + 0.27 * crown + 0.35 * beat);
  vec3 tubeColor = mix(vec3(0.0, 0.23, 0.84), vec3(0.06, 0.98, 1.37), smoothstep(0.42, 0.94, lamp));
  color = mix(color, col * 0.26 + tubeColor * light + glow, shell);
  float pipesLit = smoothstep(0.07, 0.39, col.b) * smoothstep(10.0, 30.0, radius) * exp(-radius / 74.0);
  if (radius < 220.0) {
    vec2 towards = vec2(sign(core.x) * 2.0, sign(core.y)) * scale;
    float relief = max(0.0, tex(px - towards).b - tex(px + towards).b);
    pipesLit *= (0.46 + 6.8 * relief) * (1.0 - smoothstep(130.0, 220.0, radius));
    color += vec3(0.02, 0.65, 0.95) * pipesLit * (0.3 + 0.7 * beat);
  }
  float steamRim = mask.g * smoothstep(0.065, 0.32, col.r);
  color += vec3(0.62, 0.38, 0.57) * steamRim * (0.28 + 0.42 * beat);
  // A soft knee keeps the brightest reflection below the contrast limit in the lane.
  float energy = sqrt(dot(color * color, vec3(0.22, 0.69, 0.09)));
  float ceiling = (0.52 - 0.17 * verge - 0.035 * sky) * (1.0 - 0.43 * quiet);
  float exposure = (ceiling + 0.34 * shell * light) / (0.58 + 0.98 * energy);
  float peak = exposure * energy;
  float shoulder = max(peak - 0.37, 0.0);
  float dim = exposure * (1.0 - shoulder * shoulder / ((0.045 + shoulder) * max(peak, 0.001)));
  float metal = smoothstep(0.045, 0.27, col.b + col.r * 0.63) * (1.0 - neon);
  float edgeFade = (0.51 - metal * 0.41 + 0.15 * neon) * smoothstep(0.17, 0.33, abs(uv.x - 0.5));
  vec3 streetLight = col * (1.0 - edgeFade * step(41.0, uLaneW) * (1.0 - 0.84 * road));
  vec3 reading = color * dim;
  float bridge = 1.0 - smoothstep(0.0, 0.115, abs(p.y / size.y - (tall ? 0.653 : 0.621)));
  reading = mix(reading, vec3(0.05, 0.043, 0.108), (0.16 + 0.46 * bridge + 0.17 * road) * (1.0 - shell) * (1.0 - sides));
  col = mix(streetLight, reading, lane);
  col += (h12(gl_FragCoord.xy) - 0.5) / 255.0;
  gl_FragColor = vec4(col, 1.0);
}`;

export default flowScene({
  frag: FRAG,
  colors: { uRain: "#a7bfee", uHaze: "#ae77da" },
  period: PERIOD,
  bloom: BLOOM,
  backdrop: paint,
  extra: masks,
  density: (w, h) => Math.min(devicePixelRatio || 1, 2, Math.sqrt(2_800_000 / (w * h))),
});
