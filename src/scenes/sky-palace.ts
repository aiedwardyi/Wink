import { flowScene } from "./flow";
import tallUrl from "./plates/sky-palace-tall.webp";
import wideUrl from "./plates/sky-palace-wide.webp";

const PERIOD = 48;
const BLOOM = 2.4;
const PHONE_HEIGHT = 1740;

const decode = (url: string) =>
  fetch(url)
    .then((r) => r.blob())
    .then((b) => createImageBitmap(b))
    .catch(() => null);
const [wide, tall] = "WebGLRenderingContext" in globalThis ? await Promise.all([wideUrl, tallUrl].map(decode)) : [null, null];

type Ctx = CanvasRenderingContext2D;

// Keep the lake in a wide crop and the near banner and blue dome on opposite edges of a phone.
function fit(g: Ctx, w: number, h: number) {
  const portrait = w < h;
  const [pw, ph] = portrait ? [1024, 1536] : [1536, 1024];
  const k = Math.max(w / pw, h / (portrait ? PHONE_HEIGHT : ph));
  const left = portrait ? Math.max(w - pw * k, -86 * k) : (w - pw * k) * 0.08;
  g.translate(left, (h - ph * k) * (portrait ? 0.16 : 1));
  g.scale(k, k);
  return k;
}

function paint(g: Ctx, w: number, h: number) {
  const plate = w < h ? tall : wide;
  if (!plate) {
    g.fillStyle = "#edf6fc";
    g.fillRect(0, 0, w, h);
    return;
  }
  fit(g, w, h);
  g.imageSmoothingQuality = "high";
  g.drawImage(plate, 0, 0);
}

// In plate pixels: red sky, green reflections, blue silk, and gold leaf cut out of alpha.
function masks(w: number, h: number, dpr: number) {
  const c = document.createElement("canvas");
  const k = Math.min(dpr, 1536 / Math.max(w, h));
  c.width = Math.max(1, Math.round(w * k));
  c.height = Math.max(1, Math.round(h * k));
  const g = c.getContext("2d", { willReadFrequently: true })!;
  g.fillRect(0, 0, c.width, c.height);
  g.scale(c.width / w, c.height / h);
  const scale = fit(g, w, h);
  const patch = (color: string, feather: number, points: number[]) => {
    g.fillStyle = color;
    g.filter = `blur(${feather * k * scale}px)`;
    g.beginPath();
    g.moveTo(points[0], points[1]);
    for (let i = 2; i < points.length; i += 2) g.lineTo(points[i], points[i + 1]);
    g.closePath();
    g.fill();
  };
  if (w < h) {
    patch("#f00", 32, [0, 0, 100, 0, 45, 268, 0, 303]);
    patch("#f00", 36, [201, 0, 1024, 0, 1024, 410, 900, 459, 864, 433, 817, 158, 767, 359, 679, 478, 517, 510, 278, 548, 221, 389, 215, 258, 279, 105]);
    patch("#0f0", 4, [320, 1150, 837, 1157, 841, 1190, 915, 1194, 922, 1164, 1024, 1167, 1024, 1414, 907, 1423, 790, 1354, 715, 1349, 632, 1324, 619, 1285, 529, 1269, 459, 1217, 386, 1185]);
    patch("#00f", 16, [107, 184, 127, 186, 121, 455, 156, 712, 165, 797, 135, 906, 91, 959, 116, 864, 115, 749, 93, 508, 24, 415, 59, 332, 102, 296]);
    patch("#00f", 7, [167, 581, 179, 585, 181, 851, 193, 950, 159, 1009, 172, 911]);
  } else {
    patch("#f00", 34, [0, 0, 1536, 0, 1536, 439, 1454, 488, 1407, 374, 1318, 513, 1256, 573, 1150, 499, 1020, 453, 843, 555, 639, 581, 473, 481, 361, 404, 289, 258, 210, 318, 93, 152, 0, 243]);
    patch("#0f0", 4, [705, 876, 1520, 895, 1451, 936, 1380, 1024, 985, 1024, 958, 966, 899, 932, 884, 970, 868, 974, 852, 930, 808, 927, 795, 959, 778, 953, 759, 894, 729, 892, 712, 918]);
    patch("#00f", 11, [123, 517, 143, 549, 185, 579, 186, 610, 260, 671, 273, 732, 229, 677, 164, 620]);
    patch("#00f", 6, [315, 679, 358, 730, 349, 739, 317, 701]);
    patch("#00f", 5, [310, 762, 341, 810, 319, 806]);
  }

  const pins = w < h
    ? [[143, 117, 24], [210, 122, 13], [751, 510, 30], [814, 322, 16], [45, 735, 26], [147, 1081, 20], [586, 1274, 16]]
    : [[91, 272, 27], [112, 457, 20], [32, 627, 35], [389, 693, 19], [682, 858, 24], [1404, 492, 21], [1318, 622, 15], [1515, 607, 22]];
  g.filter = "none";
  g.globalCompositeOperation = "destination-out";
  for (const [x, y, r] of pins) {
    const light = g.createRadialGradient(x, y, 0, x, y, r);
    light.addColorStop(0, "#fff");
    light.addColorStop(0.12, "#ffffffba");
    light.addColorStop(0.4, "#ffffff35");
    light.addColorStop(1, "#ffffff00");
    g.fillStyle = light;
    g.fillRect(x - r, y - r, 2 * r, 2 * r);
    g.fillRect(x - r, y - 0.6, 2 * r, 1.2);
  }
  return g.getImageData(0, 0, c.width, c.height);
}

const FRAG = `
precision highp float;
uniform vec2 uSize, uBuf;
uniform float uT, uFlow, uLaneX, uLaneW;
uniform sampler2D uTex, uTex2;
uniform vec3 uBloom, uSun;

const float TAU = 6.2831853;
float hash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}

float wave(vec2 p) {
  vec2 a = floor(p), s = fract(p);
  s = s * s * (3.0 - 2.0 * s);
  float top = mix(hash(a), hash(a + vec2(1.0, 0.0)), s.x);
  float bottom = mix(hash(a + vec2(0.0, 1.0)), hash(a + 1.0), s.x);
  return mix(top, bottom, s.y) * 2.0 - 1.0;
}

vec2 gull(vec2 p, float wing, float bank, float blur) {
  float x = abs(p.x) * (1.0 + bank * sign(p.x) * 0.55);
  float joint = smoothstep(0.25, 0.82, x);
  float y = p.y - bank * p.x + x * (1.88 - x) * wing - joint * (0.18 + 0.08 * x + bank * p.x * 0.34);
  float breadth = 0.081 - joint * 0.072 + 0.104 * (1.0 - smoothstep(0.0, 0.15, x));
  float shape = (1.0 - smoothstep(0.0, blur, abs(y) - breadth)) * (1.0 - smoothstep(0.76, 1.0, x));
  float body = length((p - vec2(0.015, 0.058)) * vec2(0.63, 1.35));
  shape = max(shape, 1.0 - smoothstep(0.045, 0.12 + blur * 0.55, body));
  float sun = 1.0 - smoothstep(-0.13, 0.02, y - p.x * bank * 0.36 + body * 0.012);
  return shape * vec2(1.0, sun);
}

float mote(vec2 cell, float phase) {
  float seed = hash(floor(cell));
  float t = phase + TAU * seed;
  vec2 center = 0.5 + 0.32 * vec2(sin(t), cos(t + sin(t)));
  float radius = mix(0.011, 0.059, seed * seed);
  vec2 d = (fract(cell) - center) / radius;
  float shine = smoothstep(-0.35, 0.8, sin(t + seed * 43.0));
  return shine * (exp(-dot(d, d)) + 0.13 * exp(-0.1 * dot(d, d)));
}

void main() {
  vec2 uv = vec2(gl_FragCoord.x, uBuf.y - gl_FragCoord.y) / uBuf;
  vec2 px = uv * uSize;
  float phase = TAU * (uT / ${PERIOD}.0);
  bool phone = uSize.x < uSize.y;
  // Give the lake more room above the composer without cropping the dome.
  vec2 plate = uv;
  if (!phone) plate.y += 0.032 * smoothstep(0.0, 0.74, uv.y) * (1.0 - smoothstep(0.74, 1.0, uv.y));
  vec4 mask = texture2D(uTex2, plate);
  float scale = phone ? max(uSize.x / 1024.0, uSize.y / ${PHONE_HEIGHT}.0) : max(uSize.x / 1536.0, uSize.y / 1024.0);
  vec2 p = px / scale;
  float sky = smoothstep(0.02, 0.95, mask.r);
  float silk = smoothstep(0.02, 0.95, mask.b);
  float water = mask.g;
  float breeze = uFlow * smoothstep(0.0, 0.12, uFlow);
  vec2 offset = vec2(0.0);
  float light = 0.0;
  float glint = 0.0;

  if (sky > 0.0) {
    float wind = sin(2.0 * phase + 0.0006 * p.y);
    float curl = sin(4.0 * phase - 0.009 * p.y + 0.004 * p.x);
    offset = sky * vec2(-(16.0 + 23.0 * (1.0 - smoothstep(0.11, 0.49, uv.y))) * wind - 4.0 * curl, 4.0 * curl);
    light += sky * (0.013 * wind + 0.009 * curl);
  }
  if (silk > 0.0) {
    float fold = 14.0 * phase - p.y * (phone ? 0.018 : 0.037) + 0.006 * p.x;
    float billow = sin(fold) + 0.32 * sin(2.0 * fold + sin(3.0 * phase));
    float hem = sin(23.0 * phase - p.y * 0.063 - p.x * 0.041 + 0.55 * billow);
    float loose = smoothstep(0.43, 0.68, uv.y);
    offset += silk * (phone ? vec2(6.1, 1.7) : vec2(-3.6, 4.1)) * (billow * (0.79 + 0.74 * loose) + 0.54 * hem * loose);
    float pleat = cos(fold * 2.0 + 0.07 * p.x + 0.65 * hem);
    light += silk * (0.143 * cos(fold) + 0.061 * cos(2.0 * fold) + 0.074 * pleat * loose);
  }
  if (water > 0.0) {
    float swell = sin(13.0 * phase - 0.183 * p.y + 0.023 * p.x);
    float distance = 1.0 - smoothstep(phone ? 0.64 : 0.81, 0.99, uv.y);
    float eddy = wave(p * vec2(0.007, 0.023) + vec2(sin(3.0 * phase), cos(4.0 * phase)));
    vec2 lake = vec2(p.x * 0.038 + 0.48 * eddy, p.y * 0.18 + 6.0 * (1.0 - distance) + eddy);
    float crossWave = wave(lake + vec2(cos(7.0 * phase), 1.6 * sin(5.0 * phase + eddy)));
    float ripple = wave(lake * 2.7 + vec2(sin(11.0 * phase + eddy), 1.8 * cos(8.0 * phase) + 0.45 * swell));
    float chop = 0.61 * crossWave + 0.37 * ripple + 0.14 * swell;
    offset += water * vec2((1.58 - 0.65 * distance) * chop, 0.15 * swell + 0.39 * ripple);
    float path = uv.x - 0.93 + 0.105 * sin(2.0 * phase) + 0.014 * swell + 0.036 * eddy;
    float sunPath = 1.0 - smoothstep(0.0, 0.29, abs(path));
    float crest = sin(0.27 * p.x - 0.36 * p.y + 2.5 * crossWave + 13.0 * phase);
    glint = water * sunPath * smoothstep(0.44, 0.95, chop + 0.28 * crest);
    light += water * (0.075 * chop + sunPath * (phone ? 0.014 : 0.056) * (1.0 + crossWave));
  }
  vec2 edge = min(uv, 1.0 - uv) * uSize / scale;
  offset *= smoothstep(0.0, 55.0 + 119.0 * sky, min(edge.x, edge.y));
  vec2 coord = plate + breeze * offset * scale / uSize;
  vec3 col = texture2D(uTex, coord).rgb;
  if (phone && uv.y > 0.62) {
    vec2 r = vec2(0.47, 0.21) * smoothstep(0.62, 0.84, uv.y) / uSize;
    vec2 s = vec2(-r.y, r.x);
    col += texture2D(uTex, coord + r).rgb + texture2D(uTex, coord - r).rgb;
    col += texture2D(uTex, coord + s).rgb + texture2D(uTex, coord - s).rgb;
    col *= 0.2;
  }
  light += glint * smoothstep(0.28, 0.76, col.r) * (phone ? 0.09 : 0.22 * smoothstep(0.74, 0.90, uv.y));
  float gleam = sin(8.0 * phase + uv.x * 22.0 + uv.y * 5.0 + sin(3.0 * phase) + 2.55);
  light += (1.0 - mask.a) * (0.04 + 0.41 * smoothstep(0.52, 1.0, gleam));
  float shaft = uv.x - 0.38 * uv.y + 0.17 * sin(2.0 * phase) - 0.73;
  float sun = exp(-13.0 * shaft * shaft);
  vec2 cloudUV = vec2(uv.x - uv.y * 0.31, uv.y * 0.39) * 4.1;
  vec2 drift = vec2(1.45 * sin(2.0 * phase), 0.68 * cos(3.0 * phase));
  float opening = wave(cloudUV - drift) + 0.36 * wave(2.37 * cloudUV - 2.0 * drift);
  float clear = smoothstep(-0.46, 0.5, opening + 0.21 - 0.29 * sky);
  col *= 1.0 - breeze * (1.0 - clear) * vec3(0.148, 0.090, 0.029);
  col += breeze * uSun * (light * (0.48 + 0.52 * clear) + 0.10 * sun * clear * (1.0 - col));

  // Sun breaks through the bank of cloud above the dome.
  vec2 sunPos = phone ? vec2(0.94, 0.24) : vec2(0.05, 0.16);
  vec2 ray = (uv - sunPos) * vec2(uSize.x / uSize.y, 1.0);
  float angle = ray.x - (phone ? -0.68 : 0.53) * ray.y + 0.13 * sin(3.0 * phase);
  float halo = exp(-dot(ray, ray) * 10.0);
  float beam = exp(-angle * angle * 40.0) * (1.0 - smoothstep(0.0, 0.84, length(ray)));
  float daylight = (0.16 * halo + 0.24 * beam) * breeze * (phone ? 0.22 : 0.35 + 0.65 * sky);
  col = mix(col, vec3(1.0, 0.87, 0.58), daylight * 0.54);
  col += uSun * daylight * (1.0 - col) * 0.85;
  col += uSun * sky * breeze * (1.0 - col) * 0.36 * exp(-dot(ray, ray) * 38.0);

  if (breeze > 0.0) {
    vec2 gap = phone ? vec2(0.66, 0.23) : vec2(0.743, 0.197);
    vec2 toGap = (uv - gap) * vec2(uSize.x / uSize.y, 1.0);
    float reach = length(toGap);
    float slope = toGap.x / (max(0.0, toGap.y) + 0.21) + 0.54 + 0.1 * sin(2.0 * phase);
    float fan = exp(-2.6 * slope * slope) * smoothstep(-0.03, 0.14, toGap.y);
    float cut = slope + 0.038 * sin(12.0 * slope + phase) + 0.18 * (col.r - 0.78);
    float streak = 1.0 - smoothstep(0.0, 0.26, abs(cut - 0.15));
    float spill = 1.0 - smoothstep(0.0, 0.32, abs(slope + 0.31));
    float cloud = texture2D(uTex, mix(gap, coord, 0.64)).r;
    float rays = (0.09 + 0.66 * streak + 0.43 * spill) * (1.0 - 0.37 * smoothstep(0.61, 0.96, cloud));
    float flare = 0.48 * exp(-reach * reach * 43.0) + 0.52 * exp(-reach * 39.0);
    float warmth = breeze * (phone ? 0.68 : 1.0) * (0.83 + 0.17 * sin(5.0 * phase));
    float scatter = (flare + fan * rays * exp(-1.32 * reach)) * (1.0 - 0.36 * sky) * (1.0 - smoothstep(0.21, 0.54, reach));
    col *= 1.0 - warmth * (1.0 - scatter) * vec3(0.068, 0.045, 0.022);
    float marble = smoothstep(0.44, 0.91, col.r) * smoothstep(0.56, 0.94, uv.x) * (1.0 - sky) * (1.0 - water);
    col += warmth * scatter * ((1.0 - col) * vec3(0.86, 0.71, 0.48) + vec3(0.157, 0.089, 0.042));
    col += warmth * marble * vec3(0.069, 0.029, -0.042);
    float court = smoothstep(0.36, 0.81, uv.y) * (1.0 - water);
    float pass = uv.x - 0.34 * uv.y + 0.14 - 0.21 * sin(3.0 * phase) + 0.024 * opening;
    float pool = exp(-44.0 * pass * pass) * (0.84 + 0.16 * clear);
    float wall = (1.0 - sky) * (1.0 - water);
    col *= 1.0 - breeze * (1.0 - pool) * wall * vec3(0.145, 0.093, 0.025);
    col += court * breeze * clear * 0.068 * col * uSun;
    col += breeze * pool * (vec3(1.0, 0.77, 0.4) - col * 0.81) * (0.19 + 0.25 * wall);
  }

  float side = 1.0 - smoothstep(0.08, 0.26, uv.x);
  if (side > 0.0 && uFlow > 0.0) {
    float pollen = mote(p / 77.0, 3.0 * phase) + 0.54 * mote(p / 46.0, 5.0 * phase);
    float haze = side * (0.63 + 0.65 * beam) * smoothstep(0.25, 0.47, uv.y) * (1.0 - smoothstep(0.72, 0.96, uv.y));
    col += vec3(1.0, 0.79, 0.39) * pollen * haze * breeze * (1.0 - smoothstep(0.0, 0.23, silk)) * (phone ? 0.38 : 1.12);
  }
  if (sky > 0.0 && uFlow > 0.0) {
    float flight = fract(3.0 * phase / TAU + 0.245);
    vec2 lead = vec2(0.42 + 0.59 * flight, (phone ? 0.255 : 0.17) - 0.064 * sin(TAU * flight) + 0.016 * sin(4.0 * phase)) * uSize;
    vec2 q = (px - lead) / scale;
    if (abs(q.x) < 190.0 && abs(q.y) < 130.0) {
      float glide = sin(7.0 * phase);
      float stroke = sin(31.0 * phase + 0.9 * glide);
      float wing = 0.21 + stroke * (0.41 + 0.22 * sin(5.0 * phase));
      vec2 bank = vec2(58.0 + 24.0 * cos(5.0 * phase), -29.0 + 24.0 * sin(8.0 * phase));
      vec2 trail = vec2(116.0 + 39.0 * sin(4.0 * phase), 3.0 + 48.0 * cos(6.0 * phase));
      vec2 birds = gull(q / 14.8, wing, 0.35 * glide - 0.19 * cos(11.0 * phase), 0.165);
      birds += 0.74 * gull((q + bank) / 9.4, 0.24 + 0.47 * sin(35.0 * phase), -0.37 * cos(7.0 * phase), 0.157);
      birds += 0.55 * gull((q + trail) / 7.2, 0.37 + 0.39 * cos(39.0 * phase), 0.19 * cos(6.0 * phase), 0.21);
      float haze = smoothstep(0.0, 0.18, flight) * (1.0 - smoothstep(0.78, 1.0, flight));
      float fade = sky * haze * breeze * 0.84;
      col = mix(col, vec3(0.24, 0.39, 0.55), birds.x * fade);
      col += vec3(0.62, 0.58, 0.49) * birds.y * fade;
    }
  }

  if (uBloom.z >= 0.0) {
    float age = uBloom.z;
    float reach = min(uSize.x, uSize.y);
    float d = length(px - uBloom.xy) / reach;
    float falloff = smoothstep(0.0, 0.28, age) * (1.0 - smoothstep(0.6, ${BLOOM}, age));
    float front = (d - 0.23 * age) / (0.06 + 0.045 * age);
    col += (1.0 - col) * uSun * falloff * (0.14 * exp(-front * front) + 0.35 * exp(-9.0 * d));
  }
  vec3 highlights = max(col - 0.83, 0.0);
  col -= breeze * (1.0 - sky) * highlights * highlights / (highlights + 0.31);
  float rim = smoothstep(0.29, 0.75, length(uv - 0.5));
  col = (col - 0.5) * 1.08 + 0.46;
  col *= 1.0 - 0.09 * rim;

  float lane = 1.0 - smoothstep(uLaneW - 40.0, uLaneW + 66.0, abs(px.x - uLaneX));
  float foot = phone ? smoothstep(0.719, 0.824, uv.y) * (1.0 - smoothstep(0.86, 0.95, uv.y)) : 0.0;
  float quiet = foot * (1.0 - 0.27 * smoothstep(0.23, 0.83, uv.x));
  float header = 1.0 - smoothstep(18.0, 112.0, px.y);
  vec3 paper = mix(col, vec3(0.91, 0.96, 1.0), 0.01 + 0.085 * foot);
  float shade = dot(paper, vec3(0.213, 0.715, 0.072));
  float near = smoothstep(0.56, 0.95, uv.y) * (1.0 - 0.76 * water);
  float tone = 0.542 + 0.46 * mix(shade * shade, shade * shade * shade, 0.44 * near);
  if (phone) {
    float front = smoothstep(0.22, 0.65, uv.y);
    float cool = front * (1.0 - smoothstep(0.12, 0.80, shade));
    tone = mix(tone, 0.542 + 0.44 * smoothstep(0.27, 1.0, shade) * smoothstep(0.02, 0.87, shade), front);
    paper += vec3(-0.15, 0.034, 0.087) * cool;
    paper += (paper - shade) * 0.1 * front;
    float bridge = smoothstep(0.41, 0.59, uv.y) * (1.0 - smoothstep(0.7, 0.82, uv.y));
    paper = mix(paper, vec3(shade), 0.17 * bridge);
    tone = mix(tone, 0.74, 0.28 * bridge);
  }
  paper = tone + (paper - shade) * mix(0.83, 1.2, smoothstep(0.25, 0.75, shade));
  paper += near * vec3(0.042, 0.012, -0.035) * (0.36 + 0.64 * breeze);
  paper = mix(paper, vec3(0.92, 0.965, 1.0), 0.33 * header);
  paper = mix(paper, vec3(0.799, 0.883, 0.958), 0.81 * quiet);
  col = mix(col, paper, max(lane, header * step(1.0, uLaneW - 40.0)));
  if (phone && scale * 1536.0 < uSize.y) {
    col = mix(vec3(0.77, 0.89, 0.98), col, smoothstep(0.04, 0.14, uv.y));
    col = mix(vec3(0.83, 0.90, 0.95), col, smoothstep(0.10, 0.145, 1.0 - uv.y));
  }
  col += (hash(gl_FragCoord.xy) - 0.5) / 255.0;
  gl_FragColor = vec4(col, 1.0);
}`;

export default flowScene({
  frag: FRAG,
  colors: { uSun: "#ffe5ae" },
  period: PERIOD,
  bloom: BLOOM,
  backdrop: paint,
  extra: masks,
});
