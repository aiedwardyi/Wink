// The start page's glass stands in a small room with depth: its easing, and the few matrix steps it needs.
export type Vec3 = [number, number, number];
export type Mat = Float32Array;

export const clamp = (x: number, low = 0, high = 1) => Math.min(high, Math.max(low, x));
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const mod = (a: number, n: number) => ((a % n) + n) % n;
export const smooth = (low: number, high: number, x: number) => {
  const t = clamp((x - low) / (high - low));
  return t * t * (3 - 2 * t);
};
export const inOut = (x: number) => {
  const t = clamp(x);
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
};
export const outCubic = (t: number) => 1 - (1 - clamp(t)) ** 3;
export const outBack = (x: number, k = 1.5) => {
  const t = clamp(x) - 1;
  return 1 + (k + 1) * t * t * t + k * t * t;
};
/** Always the same number from 0 to 1 for the same n. */
export const hash = (n: number) => {
  const s = Math.sin(n * 127.1 + 11.7) * 43758.5453;
  return s - Math.floor(s);
};

export function mul(a: Mat, b: Mat): Mat {
  const out = new Float32Array(16);
  for (let c = 0; c < 16; c += 4) for (let r = 0; r < 4; r++) out[c + r] = a[r] * b[c] + a[4 + r] * b[c + 1] + a[8 + r] * b[c + 2] + a[12 + r] * b[c + 3];
  return out;
}

/** Turned by rx, ry and rz, sized by s, then moved to x, y, z. */
export function place(x: number, y: number, z: number, rx = 0, ry = 0, rz = 0, s = 1): Mat {
  const [a, b] = [Math.cos(rx), Math.sin(rx)];
  const [c, d] = [Math.cos(ry), Math.sin(ry)];
  const [e, f] = [Math.cos(rz), Math.sin(rz)];
  return new Float32Array([
    (c * e + d * b * f) * s, a * f * s, (-d * e + c * b * f) * s, 0,
    (-c * f + d * b * e) * s, a * e * s, (d * f + c * b * e) * s, 0,
    d * a * s, -b * s, c * a * s, 0,
    x, y, z, 1,
  ]);
}

const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const unit = (a: Vec3): Vec3 => {
  const l = 1 / Math.hypot(...a);
  return [a[0] * l, a[1] * l, a[2] * l];
};

export function lookAt(eye: Vec3, target: Vec3, up: Vec3): Mat {
  const z = unit([eye[0] - target[0], eye[1] - target[1], eye[2] - target[2]]);
  const x = unit(cross(up, z));
  const y = cross(z, x);
  return new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1]);
}

/** A lens whose middle is moved by ox, oy, so that a room can stand beside the words. */
export const lens = (fx: number, fy: number, near: number, far: number, ox: number, oy: number): Mat =>
  new Float32Array([fx, 0, 0, 0, 0, fy, 0, 0, ox, oy, -(far + near) / (far - near), -1, 0, 0, (-2 * far * near) / (far - near), 0]);

export const point = (m: Mat, p: Vec3): Vec3 => [
  m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
  m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
  m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
];
export const direction = (m: Mat, p: Vec3): Vec3 => [m[0] * p[0] + m[4] * p[1] + m[8] * p[2], m[1] * p[0] + m[5] * p[1] + m[9] * p[2], m[2] * p[0] + m[6] * p[1] + m[10] * p[2]];

/** The way back out of a turn, one size and a move. */
export function inverse(m: Mat): Mat {
  const k = 1 / (m[0] * m[0] + m[1] * m[1] + m[2] * m[2]);
  const out = new Float32Array(16);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) out[c * 4 + r] = m[r * 4 + c] * k;
  for (let r = 0; r < 3; r++) out[12 + r] = -(out[r] * m[12] + out[4 + r] * m[13] + out[8 + r] * m[14]);
  out[15] = 1;
  return out;
}
