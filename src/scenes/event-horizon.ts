import { VERT, flowScene } from "./flow";
import type { SceneModule } from "./scene-host";

const PERIOD = 40;
const BLOOM = 3.2;

// The orbit table shares the noise texture to keep integration out of the draw loop.
const WIDTH = 512;
const HALF_TURN = 128;
const HEIGHT = 256 + 2 * (HALF_TURN + 1) + 1;
const CRITICAL = 160;

function force(u: number) {
  return u * (1.5 * u - 1);
}

function lightPaths(data: Uint8ClampedArray) {
  const step = Math.PI / HALF_TURN;
  const pack = (index: number, value: number) => {
    const bits = Math.round(Math.min(value, 1) * 65535);
    data[index] = bits >>> 8;
    data[index + 1] = bits & 255;
  };
  for (let x = 0; x < WIDTH; x++) {
    // Concentrate samples on both sides of the critical orbit at b = 1.
    const t = (x - CRITICAL) / CRITICAL;
    const b = Math.max(0.001, 1 + t * Math.abs(t));
    let u = 0, v = 1 / (1.5 * Math.sqrt(3) * b), bend = Math.PI;
    for (let k = 0; k <= 4 * HALF_TURN; k++) {
      // Successive intersections with the disk are half a turn apart.
      if (k <= HALF_TURN) pack(4 * ((256 + k) * WIDTH + x), u);
      if (k >= HALF_TURN && k <= 2 * HALF_TURN) pack(4 * ((256 + k - HALF_TURN) * WIDTH + x) + 2, u);
      if (k >= 2 * HALF_TURN && k <= 3 * HALF_TURN) pack(4 * ((257 + k - HALF_TURN) * WIDTH + x), u);
      if (k >= 3 * HALF_TURN) pack(4 * ((257 + k - 2 * HALF_TURN) * WIDTH + x) + 2, u);
      if (u >= 1) continue;

      // RK4 on the Schwarzschild null orbit u'' + u = 3u²/2, u = Rs / r.
      const a = force(u);
      const c = force(u + 0.5 * step * v);
      const d = force(u + 0.5 * step * v + 0.25 * step * step * a);
      const e = force(u + step * v + 0.5 * step * step * c);
      const next = u + step * v + step * step * (a + c + d) / 6;
      v += step * (a + 2 * c + 2 * d + e) / 6;
      if (next <= 0) {
        // Interpolate the escape angle where the ray reaches infinity.
        bend = Math.max(0, step * (k + u / (u - next)) - Math.PI);
        break;
      }
      u = next;
    }
    pack(4 * ((HEIGHT - 1) * WIDTH + x), bend / Math.PI);
  }
}

function atlas() {
  const image = new ImageData(WIDTH, HEIGHT);
  const cells = new Uint32Array(image.data.buffer);
  let seed = 19337;
  for (let y = 0; y < 255; y++) {
    for (let x = 0; x < 255; x++) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      cells[y * WIDTH + x] = seed;
    }
    // Close both the short plasma orbit and the full star field at the seam.
    cells[y * WIDTH + 24] = cells[y * WIDTH];
    cells[y * WIDTH + 255] = cells[y * WIDTH];
  }
  cells.copyWithin(255 * WIDTH, 0, 256);
  lightPaths(image.data);
  return image;
}
// Worked out as the chunk lands: in a tile's first frame it holds up a scroll.
const ATLAS = atlas();

const FRAG = `
precision highp float;
uniform vec2 uSize, uBuf;
uniform float uT, uFlow, uLaneX, uLaneW;
uniform vec3 uBloom;
uniform highp sampler2D uTex2;
const float TAU = 6.2831853;
const vec2 atlasSize = vec2(${WIDTH}.0, ${HEIGHT}.0);
float phase;
float sq(float x) { return x * x; }
vec4 field(vec2 p) { return texture2D(uTex2, (fract(p) * 255.0 + 0.5) / atlasSize); }
float cloud(vec2 p) {
  vec2 f = fract(p);
  return field((floor(p) + f * f * (3.0 - 2.0 * f)) / 255.0).r;
}
float dust(vec2 p) {
  return 0.45 * cloud(p) + 0.28 * cloud(p * 2.1) + 0.16 * cloud(p * 4.3)
       + 0.08 * cloud(p * 9.7) + 0.03 * cloud(p * 21.4);
}

vec3 stars(vec2 p, float size, float depth, float blur) {
  vec2 q = p / size;
  vec4 h = field(floor(q) / 255.0);
  vec2 d = (fract(q) - 0.14 - 0.72 * h.xy) * size;
  float bright = sq(sq(h.z));
  float focus = smoothstep(0.66, 1.34, depth) * smoothstep(0.55, 0.82, h.y);
  float w = blur + depth * (0.16 + 0.56 * bright) + focus * (0.7 + 3.1 * h.x);
  float r2 = dot(d, d) / sq(w);
  float light = exp(-r2) + 0.13 * bright * exp(-0.08 * r2);
  if (depth > 1.0 && bright > 0.74 && focus < 0.2) {
    vec2 ray = abs(d) / w;
    light += 0.45 * exp(-4.0 * min(ray.x, ray.y) - 0.32 * max(ray.x, ray.y)) + 0.06 * exp(-0.015 * r2);
  }
  light *= bright * depth * (1.0 + 0.28 * sin(TAU * (h.x + 8.0 * phase))) / (1.0 + 6.0 * focus);
  return light * mix(vec3(0.55, 0.67, 1.0), vec3(1.0, 0.82, 0.62), h.w);
}

float unpackRay(vec2 bytes) { return dot(bytes, vec2(256.0, 1.0) / 257.0); }
float rayColumn(float b) {
  float t = b - 1.0;
  return ${CRITICAL}.0 * (1.0 + sign(t) * sqrt(abs(t)));
}

vec2 readRay(vec2 cell) {
  vec4 v = texture2D(uTex2, (cell + 0.5) / atlasSize);
  return vec2(unpackRay(v.rg), unpackRay(v.ba));
}

// Filter the reconstructed distances so an 8-bit sampler can't terrace the disk.
vec2 crossings(vec2 uv) {
  vec2 p = floor(uv), f = uv - p;
  vec2 a = mix(readRay(p), readRay(p + vec2(1.0, 0.0)), f.x);
  vec2 b = mix(readRay(p + vec2(0.0, 1.0)), readRay(p + 1.0), f.x);
  return mix(a, b, f.y);
}

float bending(float r) {
  float inv = 1.0 / r;
  float weak = inv * (0.7698 + inv * (0.43633 + 0.30412 * inv));
  if (r >= 5.8) return weak;
  float x = rayColumn(r);
  vec2 pos = vec2(floor(x), atlasSize.y - 1.0);
  float alpha = 0.5 * TAU * mix(readRay(pos).x, readRay(pos + vec2(1.0, 0.0)).x, fract(x));
  return mix(alpha, weak, smoothstep(5.0, 5.8, r));
}

float beacon(vec2 p, float width) {
  float d = dot(p, p) / sq(width);
  return exp(-d) + 0.14 * exp(-0.12 * d) + 0.026 * exp(-0.018 * d);
}

vec3 sky(vec2 q, float scale, float pixel) {
  // A negative source radius gives the inverted image of both the stars and the nebula.
  float b = max(length(q), 1.0);
  vec2 p = q * (1.0 - 3.8 * bending(b) / b);
  float g = dust(p * vec2(0.91, 0.72) + vec2(4.3, 5.7));
  float lace = dust(p * 4.8 + 1.4 * g + vec2(8.5, 11.1));
  float ridge = p.x + 0.78 * p.y + 1.17 * (g - 0.5) + 0.12;
  float band = exp(-1.26 * sq(ridge));
  float dark = exp(-36.0 * sq(ridge - 0.58 * lace + 0.29));
  float mist = (0.06 + band) * sq(max(0.0, g + lace - 0.57)) * (1.0 - 0.83 * dark);
  vec3 pigment = mix(vec3(0.13, 0.21, 0.37), vec3(0.37, 0.22, 0.39), smoothstep(0.33, 0.78, lace));
  vec3 haze = pigment * mist + vec3(0.02, 0.029, 0.056) * band * (0.2 + g);

  float veil = p.x + 0.72 * p.y + 10.7 + 1.25 * (g - 0.5);
  float cloudbank = exp(-0.75 * sq(veil)) * sq(max(0.0, g + lace - 0.60));
  haze += mix(vec3(0.095, 0.184, 0.27), vec3(0.21, 0.094, 0.19), g) * cloudbank;
  vec2 a = p * scale;
  float caustic = exp(-sq((b - 2.05) * 2.9));
  float blur = (0.31 + 0.58 * caustic) * pixel;
  vec3 distant = stars(a + vec2(47.7, 19.2), 7.0, 0.43, blur) + stars(a + 65.0, 25.0, 0.78, blur);
  vec2 drift = 2.7 * vec2(sin(TAU * phase), cos(TAU * phase));
  vec3 local = stars(a + vec2(31.0, 12.0) + drift, 86.0, 1.39, blur);
  vec2 parallax = 5.0 * vec2(sin(TAU * 2.0 * phase), cos(TAU * 2.0 * phase));
  local += 0.58 * stars(a + vec2(127.0, 39.0) + parallax, 154.0, 1.73, blur + 0.57);
  local *= 1.0 - 0.51 * caustic;
  distant *= 1.0 - 0.67 * caustic;
  if (abs(b - 2.05) < 0.5) {
    local += vec3(0.54, 0.63, 0.78) * beacon(a - scale * vec2(-0.057, 0.092), 0.84 + blur);
    local += vec3(0.62, 0.50, 0.34) * beacon(a - scale * vec2(-0.143, 0.135), 0.65 + blur);
    local += vec3(0.45, 0.53, 0.72) * beacon(a - scale * vec2(0.12, 0.19), 0.92 + blur);
  }
  return vec3(0.009, 0.009, 0.021) + haze + local * (0.61 + 0.39 * lace)
       + distant * (0.27 + 0.62 * g + 1.68 * mist + 1.6 * cloudbank);
}

// Unroll the disk in turns and stretch the turbulence along each orbit.
vec4 plasma(vec2 uv) {
  vec2 p = fract(uv) * vec2(24.0, 255.0);
  vec2 f = fract(p);
  return texture2D(uTex2, (floor(p) + f * f * (3.0 - 2.0 * f) + 0.5) / atlasSize);
}
float threads(float angle, float radius, float detail) {
  float s = log(radius * 0.5);
  vec2 flow = vec2(angle + 0.12 * s + 2.0 * phase, s);
  vec4 curl = plasma(flow * vec2(2.0, 0.015));
  flow += (curl.xy - 0.5) * vec2(0.019, 0.103);
  vec4 eddy = plasma(flow * vec2(4.0, 0.036) + vec2(phase, 0.0));
  flow += (eddy.yx - 0.5) * vec2(0.005, 0.031);
  vec4 silk = plasma(flow * vec2(7.0, 0.071) + vec2(3.0 * phase, phase));
  float crest = 1.0 - abs(0.68 - silk.y - 0.36 * eddy.z);
  float heat = 0.36 * curl.z + 0.41 * eddy.w + 0.23 * silk.w;
  float fibers = mix(0.86, 0.36 + 1.22 * sq(sq(crest)), detail);
  return 0.12 + exp2(4.7 * (heat - 0.54)) * fibers;
}

vec4 gas(float u, float angle, float impact, float detail) {
  if (u <= 0.0833 || u >= 0.601) return vec4(0.0);
  float radius = 1.0 / u;
  float edge = smoothstep(1.67, 2.28, radius) * (1.0 - smoothstep(6.8, 12.0, radius));
  float heat = threads(angle, radius, detail);
  float core = exp(-sq((radius - 2.07) * 6.9));
  float power = edge * (4.3 * sq(sq(min(1.0, 2.22 * u))) + 5.7 * core);
  float shift = sqrt(1.0 - 1.5 * u) / max(0.45, 1.0 - 1.83712 * impact * u * sqrt(u));
  float gain = 0.32 + 0.71 * shift * shift;
  vec3 tint = mix(vec3(1.0, 0.49, 0.21), vec3(1.0, 0.86, 0.61), smoothstep(0.48, 1.35, shift));
  float depth = edge * (1.0 - smoothstep(3.6, 8.4, radius));
  return vec4(tint * (gain * power * heat), 0.96 * depth);
}

vec4 disk(vec2 p, float r, float pixel, float flare) {
  const float cs = 0.134, sn = 0.990981;
  vec2 dir = p / r;
  float phi = atan(cs, sn * dir.y);
  float angle = atan(sn * cos(phi) + cs * dir.y * sin(phi), dir.x * sin(phi) + 0.000001) / TAU;
  float impact = -p.x * sn;
  float azimuth = atan(p.y, p.x + 0.000001) / TAU;
  vec2 arc = vec2(azimuth + 0.053 * r + phase, 0.049 * r);
  vec4 billow = plasma(arc * vec2(2.0, 1.0));
  arc += (billow.xy - 0.5) * vec2(0.013, 0.0048);
  vec4 strand = plasma(arc * vec2(4.0, 3.3) + vec2(phase, 0.0));
  float height = smoothstep(0.76, 1.16, r) * (0.058 * (billow.x - 0.5) + 0.044 * (strand.z - 0.5));
  vec2 uv = vec2(rayColumn(r), 256.0 + phi * (2.0 * ${HALF_TURN}.0 / TAU));
  vec2 orbit = crossings(uv) * (1.0 + height);
  float detail = 1.0 - smoothstep(0.005, 0.026, pixel);
  vec4 front = gas(orbit.x, angle, impact, detail * smoothstep(0.1, 0.64, r));
  vec4 back = gas(orbit.y, angle + 0.5, impact, 0.65 * detail);
  vec3 light = vec3(0.0);
  if (r > 1.0 && r < 1.21) {
    // The next two crossings collapse to a few pixels against the shadow.
    vec2 loop = crossings(uv + vec2(0.0, ${HALF_TURN + 1}.0));
    vec4 third = gas(loop.x, angle, impact, 0.0);
    vec4 fourth = gas(loop.y, angle + 0.5, impact, 0.0);
    light = 0.35 * (third.rgb + (1.0 - third.a) * fourth.rgb);
  }
  float beam = 0.91 - 0.36 * dir.x;
  float mist = 0.68 * billow.z + 0.32 * strand.y;
  float knots = exp2((mist - 0.5) * 3.5);
  float veil = mix(1.0, knots, smoothstep(0.61, 1.32, r));
  float edge = r - 1.001;
  float line = exp(-sq(edge / (0.0012 + 0.54 * pixel)));
  float flicker = 0.87 + 0.13 * sin(TAU * (angle * 4.0 + 7.0 * phase));
  light += vec3(1.0, 0.85, 0.56) * (13.5 * line * beam * flicker);
  light = back.rgb + (1.0 - back.a) * light;
  light = front.rgb + (1.0 - front.a) * light;
  light *= veil;

  float rim = exp(-abs(edge) * 38.0) + 0.43 * exp(-abs(edge) * 6.1);
  float scatter = 0.94 * rim * beam * smoothstep(0.56, 0.99, r) * (0.65 + 0.35 * veil);
  float plane = abs(p.y - 0.114 + 0.039 * sq(p.x));
  float halo = (0.49 * exp(-plane * 10.0) + 0.15 * exp(-plane * 2.7)) * exp(-0.23 * sq(p.x));
  scatter += halo * smoothstep(-0.29, 0.09, p.y + 0.17 * sq(p.x));
  light += vec3(1.0, 0.51, 0.19) * scatter;
  return vec4(light * (0.88 + 0.34 * uFlow + 0.65 * flare), (1.0 - front.a) * (1.0 - back.a));
}

void main() {
  vec2 uv = vec2(gl_FragCoord.x, uBuf.y - gl_FragCoord.y) / uBuf;
  vec2 px = uv * uSize;
  bool tile = uLaneX < -1000.0 && uSize.y < 300.0;
  bool phone = uSize.x < uSize.y && !tile;
  float S = min(uSize.x, uSize.y);
  float margin = max(0.0, uSize.x - uLaneX - uLaneW + 40.0);
  float radius = tile ? S * 0.231 : phone ? 0.181 * S : min(0.104 * uSize.x, clamp(0.515 * margin, 0.132 * S, 0.20 * S));
  vec2 center = tile ? uSize * vec2(0.695, 0.564)
              : phone ? vec2(0.344 * uSize.x, 0.199 * S) : vec2(uSize.x - 0.451 * radius, uSize.y * 0.297);
  float pixel = uSize.x / uBuf.x;
  mat2 tilt = phone ? mat2(0.97437, 0.22495, -0.22495, 0.97437) : mat2(0.96126, 0.27564, -0.27564, 0.96126);
  vec2 p = tilt * ((px - center) / radius);
  float r = max(length(p), 0.0001);
  phase = uT / ${PERIOD}.0;
  vec2 starsAt = p;
  float flare = 0.0, wave = 0.0;
  if (uBloom.z >= 0.0) {
    vec2 delta = px - uBloom.xy;
    float age = uBloom.z;
    float env = smoothstep(0.0, 0.2, age) * (1.0 - smoothstep(1.25, ${BLOOM}, age));
    float travel = max(uSize.x, uSize.y) * (0.63 * age - 0.06 * age * age);
    float offset = (length(delta) - travel) / (S * 0.06);
    wave = exp(-offset * offset) * env;
    starsAt += tilt * delta / max(length(delta), 1.0) * wave * offset * 0.34;
    flare = env * 1.25 * exp(-sq((length(center - uBloom.xy) - travel) / (0.44 * S)));
  }
  vec4 gasLight = vec4(0.0, 0.0, 0.0, 1.0);
  if (r < 5.0) gasLight = disk(p, r, pixel / radius, flare);
  vec3 col = vec3(0.0);
  if (r > 1.08) {
    col = sky(starsAt, radius, pixel) + vec3(0.113, 0.102, 0.19) * wave;
    col *= gasLight.a * smoothstep(1.08, 1.34, r) * (phone ? 0.78 : 1.0);
  }
  vec3 light = gasLight.rgb;

  // Limit the entire transcript, including the gaps where timestamps and controls sit.
  float edge = abs(px.x - uLaneX) - uLaneW + 40.0;
  float openSky = tile ? 1.0 : phone ? 0.0 : 1.0 - sq(1.0 - smoothstep(0.0, 0.80 * radius, edge));
  vec3 energy = light / (1.0 + light * vec3(0.11, 0.118, 0.153));
  vec3 bright = 1.0 - exp2(-vec3(1.52, 1.19, 0.95) * energy);
  vec3 quiet = vec3(0.70, 0.416, 0.234) * light / (light + vec3(1.35, 1.53, 1.77));
  if (phone) {
    quiet = vec3(0.745, 0.404, 0.135) * light / (light + vec3(1.62, 1.35, 1.9));
    quiet += vec3(-0.037, 0.044, 0.052) * smoothstep(2.9, 12.0, light.g);
  } else {
    quiet += vec3(-0.095, 0.028, 0.067) * smoothstep(2.3, 11.0, light.g);
  }
  vec3 dim = quiet + (1.0 - quiet) * col;
  float power = dot(dim * dim, vec3(0.213, 0.715, 0.072));
  dim *= inversesqrt(max(1.0, 7.42 * power));
  col = mix(dim, bright + (1.0 - bright) * col, openSky);
  col *= 1.0 - 0.18 * smoothstep(0.51, 0.85, length(uv - 0.5));
  if (phone) {
    col *= 0.046 + 0.954 * smoothstep(48.0, 73.0, px.y);
    col *= 1.0 - 0.7 * smoothstep(0.56, 0.86, uv.y);
  }
  vec2 grain = field(gl_FragCoord.xy / 255.0).xy;
  col += (grain.x - grain.y) * smoothstep(0.0, 0.02, col.r + col.b) * (1.7 / 255.0);
  gl_FragColor = vec4(col, 1.0);
}`;

export default {
  pauseOnBlur: true,
  shaders: [VERT, FRAG],
  create(api) {
    return flowScene({
      frag: FRAG, period: PERIOD, colors: {}, bloom: BLOOM, extra: () => ATLAS,
      density(w, h) {
        const cap = h < 300 ? 2 : w < h ? 1.75 : 1.5;
        return Math.min(Math.max(1.5, devicePixelRatio || 1), cap, Math.sqrt(3_000_000 / (w * h)));
      },
    }).create(api);
  },
} satisfies SceneModule;
