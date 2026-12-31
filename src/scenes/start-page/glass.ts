// Draws the start page's glass with the graphics card: slabs, drawings and glows, from the back to the front.
import { astra } from "../astra-wave";
import { FRAGMENT, VERTEX } from "./glass-shader";
import { inverse, mul, place, point, smooth, type Mat, type Vec3 } from "./maths";
import type { Four, Spot } from "./spot";

export type Skin = {
  day: boolean;
  /** The chat's own background is the one this glass was made for. */
  ribbon: boolean;
  /** The skin's ground, and what turns the background's blue into the skin's own color. */
  base: Vec3;
  hue: number[];
  /** The same turn as a CSS filter. */
  tint: string;
};
/** The background as it stands now: how far it has rolled, its form for this window, and where it is dim. */
export type Light = { phase: number; form: number; lamp: number };
type Turn = { rx?: number; ry?: number; rz?: number };
export type Slab = Turn & {
  alpha?: number;
  depth?: number;
  bevel?: number;
  /** How much the light behind it is blurred. */
  frost?: number;
  shadow?: number;
  /** How soft the shadow is. */
  spread?: number;
  /** From glass at 0 to its own color at 1. */
  lit?: number;
  color?: Vec3;
  /** At 1 a window onto the background, cut out at `crop`. */
  clear?: number;
  crop?: Four;
  /** Radius, half its width, half its angle, its angle: a ring, or a piece of one. */
  ring?: Four;
  piece?: Four;
  picture?: string;
  pictureAlpha?: number;
  /** How far the picture has run into the glass, 0 to 1. */
  wipe?: number;
};
type Stroke = Turn & { alpha?: number; color?: Vec3 };
export type Eye = { view: Mat; look: Mat; at: Vec3; alpha: number; size: number };

const BOTS = {
  nova: { light: [0.94, 0.97, 1], dark: [0.13, 0.16, 0.42], line: [0.62, 0.46, 1] },
  lyra: { light: [0.8, 0.93, 1], dark: [0.1, 0.22, 0.52], line: [0.2, 0.78, 1] },
} satisfies Record<string, { light: Vec3; dark: Vec3; line: Vec3 }>;
const NAMES = ["uView", "uPlace", "uHalf", "uPad", "uSky", "uBack", "uPicture", "uMode", "uForm", "uSize", "uRadius", "uDepth", "uAlpha", "uDay", "uFrost", "uLit", "uSeen", "uInk", "uClear",
  "uAspect", "uBevel", "uSpread", "uWipe", "uEye", "uColor", "uInkColor", "uBase", "uArc", "uMap", "uCrop", "uEdge", "uHead", "uRibbon", "uAxes", "uHue"] as const;
const SKY = ["phase", "dark", "px", "shape", "dial", "shine", "lamp", "open"] as const;
const FLAT = place(0, 0, 0);
const WHOLE: Four = [0, 0, 1, 1];
const WHITE: Vec3 = [1, 1, 1];
const MODE = { slab: 0, shadow: 1, drawing: 2, glow: 3, ribbon: 4, ground: 5 };

export type Glass = ReturnType<typeof createGlass>;

export function createGlass(canvas: HTMLCanvasElement, gl: WebGL2RenderingContext) {
  const link = <Name extends string>(vertex: string, fragment: string, corner: string, names: readonly Name[]) => {
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.bindAttribLocation(program, 0, corner);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) || "glass shader");
    // SAFETY: one entry for each of the names.
    return { program, at: Object.fromEntries(names.map((name) => [name, gl.getUniformLocation(program, name)])) as Record<Name, WebGLUniformLocation | null> };
  };
  const wave = link(astra.vertex, astra.frag, "a", SKY);
  const glass = link(VERTEX, FRAGMENT, "corner", NAMES);
  const u = glass.at;
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.disable(gl.DEPTH_TEST);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.useProgram(glass.program);
  gl.uniform1i(u.uSky, 0);
  gl.uniform1i(u.uBack, 1);
  gl.uniform1i(u.uPicture, 2);

  const texture = () => {
    const made = gl.createTexture();
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, made);
    for (const [key, value] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, key, value);
    return made;
  };
  const target = () => ({ texture: texture(), frame: gl.createFramebuffer(), w: 0, h: 0 });
  const size = (into: ReturnType<typeof target>, w: number, h: number) => {
    if (into.w === w && into.h === h) return;
    Object.assign(into, { w, h });
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, into.texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, into.frame);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, into.texture, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  };
  // The light everything here is lit with: the background once more, small, with all its blurs.
  const sky = target();
  size(sky, 560, 400);
  const back = target();
  const pictures = new Map<string, WebGLTexture>();

  let skin: Skin = { day: false, ribbon: true, base: [0, 0, 0], hue: [1, 0, 0, 0, 1, 0, 0, 0, 1], tint: "none" };
  let light: Light = { phase: 0, form: 1, lamp: 0 };
  let eye: Eye = { view: FLAT, look: FLAT, at: [0, 0, 0], alpha: 1, size: 1 };
  let map = WHOLE;
  let here: Mat | null = null;
  const stack: (Mat | null)[] = [];

  const draw = () => gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  const turned = (c: Vec3): Vec3 => {
    const h = skin.hue;
    return [h[0] * c[0] + h[3] * c[1] + h[6] * c[2], h[1] * c[0] + h[4] * c[1] + h[7] * c[2], h[2] * c[0] + h[5] * c[1] + h[8] * c[2]];
  };
  const plain = (): Vec3 => (skin.day ? [0.17, 0.21, 0.5] : [0.92, 0.96, 1]);

  function background(height: number, open: number) {
    gl.disable(gl.BLEND);
    gl.useProgram(wave.program);
    gl.uniform1f(wave.at.shape, light.form);
    gl.uniform1f(wave.at.px, (0.94 * light.form) / height);
    gl.uniform1f(wave.at.dark, skin.day ? 0 : 1);
    gl.uniform1f(wave.at.dial, 0);
    gl.uniform1f(wave.at.shine, 0);
    gl.uniform1f(wave.at.lamp, light.lamp);
    gl.uniform1f(wave.at.open, open);
    gl.uniform1f(wave.at.phase, light.phase);
    draw();
    gl.enable(gl.BLEND);
  }

  function everywhere(mode: number) {
    gl.uniformMatrix4fv(u.uView, false, FLAT);
    gl.uniformMatrix4fv(u.uPlace, false, FLAT);
    gl.uniform1i(u.uMode, mode);
    gl.uniform2f(u.uHalf, 1, 1);
    gl.uniform1f(u.uPad, 0);
    gl.uniform1f(u.uAlpha, 1);
    draw();
  }

  /** Null when it is too near to the eye or too faint to see. */
  function put(mode: number, x: number, y: number, z: number, hx: number, hy: number, pad: number, alpha: number, turn: Turn): Mat | null {
    const own = place(x, y, z, turn.rx, turn.ry, turn.rz);
    const m = here ? mul(here, own) : own;
    const l = eye.look;
    const far = -(l[2] * m[12] + l[6] * m[13] + l[10] * m[14] + l[14]);
    const a = alpha * eye.alpha * smooth(0.25 * eye.size, 1.7 * eye.size, far);
    if (a < 0.004) return null;
    gl.uniformMatrix4fv(u.uPlace, false, m);
    gl.uniform1i(u.uMode, mode);
    gl.uniform2f(u.uHalf, hx, hy);
    gl.uniform1f(u.uPad, pad);
    gl.uniform1f(u.uAlpha, a);
    return m;
  }

  function slab(x: number, y: number, z: number, hx: number, hy: number, round: number, o: Slab = {}) {
    const { alpha = 1, depth = 0.1, shadow = 1, spread = 0.26 } = o;
    gl.uniform1f(u.uRadius, Math.min(round, hx, hy));
    gl.uniform1i(u.uForm, o.ring ? 1 : o.piece ? 2 : 0);
    gl.uniform4fv(u.uArc, o.ring ?? o.piece ?? WHOLE);
    if (shadow && put(MODE.shadow, x, y - spread * 0.5, z - 0.04, hx, hy, spread * 2.6, alpha * shadow, o)) {
      gl.uniform1f(u.uSpread, spread);
      draw();
    }
    const m = put(MODE.slab, x, y, z, hx, hy, depth * 1.2 + 0.03, alpha, o);
    if (!m) return;
    const scale = Math.hypot(m[0], m[1], m[2]);
    const picture = o.picture ? pictures.get(o.picture) : undefined;
    gl.uniform3fv(u.uEye, point(inverse(m), eye.at));
    gl.uniform1f(u.uDepth, depth);
    gl.uniformMatrix2fv(u.uAxes, false, [m[0] / scale, m[1] / scale, m[4] / scale, m[5] / scale]);
    gl.uniform1f(u.uBevel, Math.min(o.bevel ?? 0.09, hy * 0.9));
    gl.uniform1f(u.uFrost, o.frost ?? 1);
    gl.uniform1f(u.uLit, o.lit ?? 0);
    gl.uniform1f(u.uClear, o.clear ?? 0);
    gl.uniform4fv(u.uCrop, o.crop ?? WHOLE);
    gl.uniform3fv(u.uColor, turned(o.color ?? plain()));
    gl.uniform1f(u.uInk, picture ? o.pictureAlpha ?? 1 : 0);
    gl.uniform1f(u.uWipe, o.wipe ?? 1);
    gl.uniform3fv(u.uInkColor, WHITE);
    if (picture) gl.bindTexture(gl.TEXTURE_2D, picture);
    draw();
  }

  /** A line of light. */
  const bar = (x: number, y: number, z: number, hx: number, hy: number, alpha = 1, o: Slab = {}) =>
    slab(x, y, z, hx, hy, hy, { depth: 0.015, shadow: 0, bevel: 0.02, lit: 0.92, alpha, ...o });

  function drawing(key: string, x: number, y: number, z: number, hx: number, hy: number, o: Stroke = {}) {
    const picture = pictures.get(key);
    if (!picture || !put(MODE.drawing, x, y, z, hx, hy, 0, o.alpha ?? 1, o)) return;
    gl.uniform4fv(u.uCrop, WHOLE);
    gl.uniform3fv(u.uInkColor, turned(o.color ?? plain()));
    gl.bindTexture(gl.TEXTURE_2D, picture);
    draw();
  }

  function glow(x: number, y: number, z: number, hx: number, color: Vec3, alpha: number, hy = hx) {
    if (!put(MODE.glow, x, y, z, hx, hy, 0, skin.day ? alpha * 0.4 : alpha, {})) return;
    gl.uniform3fv(u.uColor, turned(color));
    draw();
  }

  /** Everything drawn in `inside` stands at this place. */
  function group(x: number, y: number, z: number, rx: number, ry: number, rz: number, scale: number, inside: () => void) {
    const m = place(x, y, z, rx, ry, rz, scale);
    stack.push(here);
    here = here ? mul(here, m) : m;
    inside();
    here = stack.pop() ?? null;
  }

  return {
    slab,
    bar,
    drawing,
    glow,
    group,
    day: () => skin.day,
    blue: (): Vec3 => (skin.day ? [0.23, 0.43, 0.98] : [0.37, 0.62, 1]),
    violet: (): Vec3 => (skin.day ? [0.47, 0.33, 0.95] : [0.58, 0.44, 1]),
    has: (key: string) => pictures.has(key),
    picture(key: string, image: HTMLCanvasElement) {
      const made = texture();
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
      gl.generateMipmap(gl.TEXTURE_2D);
      pictures.set(key, made);
    },
    /** Wink's own face of a bot, cut out of glass. */
    bot(x: number, y: number, z: number, scale: number, who: keyof typeof BOTS, o: Turn & { blink?: number; glass?: Slab } = {}) {
      const colors = BOTS[who];
      group(x, y, z, o.rx ?? 0, o.ry ?? 0, o.rz ?? 0, scale, () => {
        slab(0, 0, 0, 1, 1, 0.52, { depth: 0.34, spread: 0.3, bevel: 0.2, ...o.glass });
        glow(0, 0, 0.02, 1.5, colors.line, 0.16);
        drawing("chevron", -0.26, 0.07, 0.05, 0.46, 0.46 * (1 - (o.blink ?? 0) * 0.88), { color: skin.day ? colors.dark : colors.light });
        bar(0.4, -0.36, 0.05, 0.24, 0.085, 1, { color: colors.line, lit: 1 });
      });
    },
    /** Glass in front of glass: what stands so far becomes the light behind the next piece. */
    behind() {
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, back.frame);
      gl.blitFramebuffer(0, 0, canvas.width, canvas.height, 0, 0, back.w, back.h, gl.COLOR_BUFFER_BIT, gl.LINEAR);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.activeTexture(gl.TEXTURE1);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.activeTexture(gl.TEXTURE2);
      gl.uniform1f(u.uSeen, 1);
    },

    resize: () => size(back, Math.max(2, canvas.width >> 1), Math.max(2, canvas.height >> 1)),
    /** `part` is the piece of the chat this canvas covers. With `ground` it brings the background along, for a picture that stands on a card. */
    begin(now: Skin, shine: Light, part: Four, { edge, head }: Spot, ground: boolean) {
      skin = now;
      light = shine;
      map = part;
      const { width, height } = canvas;
      gl.bindFramebuffer(gl.FRAMEBUFFER, sky.frame);
      gl.viewport(0, 0, sky.w, sky.h);
      background(sky.h, ground ? 0.85 : 0.55);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, sky.texture);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, width, height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (ground && skin.ribbon) {
        const [w, h] = [width / part[2], height / part[3]];
        gl.viewport(-part[0] * w, -(1 - part[1] - part[3]) * h, w, h);
        background(h, 0.85);
        gl.viewport(0, 0, width, height);
      }
      gl.useProgram(glass.program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, sky.texture);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, back.texture);
      gl.activeTexture(gl.TEXTURE2);
      gl.uniform2f(u.uSize, width, height);
      gl.uniform4fv(u.uMap, part);
      gl.uniform4fv(u.uEdge, edge);
      gl.uniform2fv(u.uHead, head);
      gl.uniform1f(u.uAspect, width / part[2] / (height / part[3]));
      gl.uniform1f(u.uDay, skin.day ? 1 : 0);
      gl.uniform3fv(u.uBase, skin.base);
      gl.uniformMatrix3fv(u.uHue, false, skin.hue);
      gl.uniform1f(u.uSeen, 0);
      if (ground && !skin.ribbon) everywhere(MODE.ground);
    },
    look(from: Eye) {
      eye = from;
      here = null;
      stack.length = 0;
      gl.uniformMatrix4fv(u.uView, false, from.view);
    },
    /** The background's front ribbon passes before the glass, so the glass stands in the light and not on it. */
    ribbon() {
      gl.uniform4f(u.uRibbon, light.phase, light.form, (0.94 * light.form * map[3]) / canvas.height, light.lamp);
      everywhere(MODE.ribbon);
    },
    dispose: () => gl.getExtension("WEBGL_lose_context")?.loseContext(),
  };
}
