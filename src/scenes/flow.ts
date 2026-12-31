// A one-pass shader scene on Neon Grid's motion rule: it rolls while Wink
// works and glides to a still on reply. The shader gets uT, a clock that only
// moves with the flow, and uFlow, how fast it moves now.
import type { ChatSceneModule, SceneApi } from "./scene-host";

const ROLL_CAP_MS = 30000;

export type FlowSpec = {
  frag: string;
  vertex?: string;
  uniforms?: (gl: WebGLRenderingContext, program: WebGLProgram, api: SceneApi) => (seconds: number) => void;
  density?: (width: number, height: number) => number;
  colors: Record<string, string>;
  /** Seconds after which every motion in the shader repeats; uT wraps there so it never loses float precision. */
  period: number;
  /** Thin lines need the screen's density; soft looks upsample cleanly from css px. */
  sharp?: boolean;
  /** Painted once per size into uTex, at the buffer's density. */
  backdrop?: (g: CanvasRenderingContext2D, w: number, h: number) => void;
  /** Built with the backdrop into uTex2 as raw RGBA, so all four channels carry data (a canvas would zero the colour wherever alpha is 0). */
  extra?: (w: number, h: number, dpr: number) => ImageData | null;
  stretchWhileResizing?: boolean;
  /** Seconds a reply's bloom lasts. The shader gets uBloom: where it rises (the reply's bubble, in layer px) and its age in s, negative when none. */
  bloom?: number;
};

export const VERT = "attribute vec2 a; void main() { gl_Position = vec4(a, 0.0, 1.0); }";
const BASE = ["uSize", "uBuf", "uT", "uFlow", "uLaneX", "uLaneW", "uTex", "uTex2"];
const hex = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);

export function flowScene(spec: FlowSpec): ChatSceneModule {
  // A swipe's peeked chat runs its own scene at the open chat's size: it reuses those plates instead of painting them again.
  let plates: { key: string; paper: HTMLCanvasElement | null; extra: ImageData | null } | null = null;
  let live = 0;
  function create(api: SceneApi) {
    const canvas = document.createElement("canvas");
    api.layer.append(canvas);
    let main = api.layer.parentElement;
    let width = 0;
    let height = 0;
    let clock = 0;
    const dial = api.layer.hasAttribute("data-dial-wave");
    let flow = 0;
    let flowTarget = 0;
    let settleAt = -1;
    let capAt = Infinity;
    let bloom = { x: 0, y: 0, age: -1 };

    // Without a graphics card the processor would draw every frame, so the still picture stays.
    const gl = canvas.getContext("webgl", { alpha: false, antialias: false, preserveDrawingBuffer: false, powerPreference: "low-power", failIfMajorPerformanceCaveat: true });
    const U: Record<string, WebGLUniformLocation | null> = {};
    let ready = false;
    let shown = "";
    let uniforms: ((seconds: number) => void) | undefined;
    const initialize = () => {
      if (!gl) return;
      shown = "";
      const shader = (type: number, src: string) => {
        const s = gl.createShader(type)!;
        gl.shaderSource(s, src);
        gl.compileShader(s);
        return s;
      };
      const prog = gl.createProgram();
      gl.attachShader(prog, shader(gl.VERTEX_SHADER, spec.vertex ?? VERT));
      gl.attachShader(prog, shader(gl.FRAGMENT_SHADER, spec.frag));
      gl.linkProgram(prog);
      if (gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        gl.useProgram(prog);
        gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
        const loc = gl.getAttribLocation(prog, "a");
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
        for (const name of [...BASE, ...(spec.bloom ? ["uBloom"] : []), ...Object.keys(spec.colors)]) U[name] = gl.getUniformLocation(prog, name);
        for (const [name, value] of Object.entries(spec.colors)) gl.uniform3fv(U[name], hex(value));
        if (spec.backdrop) {
          gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
          for (const [key, value] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, key, value);
          gl.uniform1i(U.uTex, 0);
        }
        if (spec.extra) {
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
          for (const [key, value] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, key, value);
          gl.uniform1i(U.uTex2, 1);
          gl.activeTexture(gl.TEXTURE0);
        }
        uniforms = spec.uniforms?.(gl, prog, api);
        ready = true;
      } else gl.deleteProgram(prog);
      if (ready) {
        main?.setAttribute("data-scene-painted", "");
        canvas.style.visibility = "";
        api.layer.style.background = "";
      }
    };
    const fallback = () => {
      ready = false;
      canvas.style.visibility = "hidden";
      main?.removeAttribute("data-scene-painted");
      api.layer.style.background = "var(--scene-fallback, linear-gradient(180deg, var(--color-app), var(--color-panel)))";
    };
    initialize();
    if (!ready) fallback();

    const render = () => {
      if (!gl || !ready) return;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(U.uSize, width, height);
      gl.uniform2f(U.uBuf, canvas.width, canvas.height);
      gl.uniform1f(U.uT, clock);
      gl.uniform1f(U.uFlow, flow);
      // The scene dims under the transcript so timestamps and actions stay readable over it.
      const col = U.uLaneX && main?.querySelector("[data-orbit-transcript] > div");
      const lane = col ? api.rectIn(col) : { cx: -1e5, w: 0 };
      gl.uniform1f(U.uLaneX, lane.cx);
      gl.uniform1f(U.uLaneW, lane.w / 2 + 40);
      if (spec.bloom) gl.uniform3f(U.uBloom, bloom.x, bloom.y, bloom.age);
      uniforms?.(clock);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };

    let first = true;
    let pending: number | undefined;
    let target = "";
    let stable = 0;
    const cancelResize = () => {
      if (pending !== undefined) cancelAnimationFrame(pending);
      pending = undefined;
      target = "";
    };
    // Layout size: a theme tile shrinks its layer with a transform.
    const resize = (frame = false): void => {
      const { clientWidth, clientHeight } = api.layer;
      const w = Math.max(1, clientWidth);
      const h = Math.max(1, clientHeight);
      const dpr = spec.density?.(w, h) ?? (spec.sharp || spec.backdrop || spec.extra ? Math.min(2, devicePixelRatio || 1) : 1);
      const key = `${w}x${h}@${dpr}`;
      if (frame) pending = undefined;
      // CSS stretches the painted canvas. Changing its buffer size would erase the picture.
      if (spec.stretchWhileResizing && !first && ready && shown && key !== shown) {
        if (target !== key) {
          target = key;
          stable = 0;
        } else if (frame) stable++;
        if (stable < 2) {
          pending ??= requestAnimationFrame(() => resize(true));
          return;
        }
      }
      cancelResize();
      first = !clientWidth || !clientHeight;
      width = w;
      height = h;
      // The next chat is mostly the same size, so its pictures are on the graphics card already.
      if (ready && key === shown) return render();
      shown = key;
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      let current = plates?.key === key ? plates : null;
      if (gl && ready && (spec.backdrop || spec.extra) && !current) {
        let paper: HTMLCanvasElement | null = null;
        if (spec.backdrop) {
          const sheet = document.createElement("canvas");
          sheet.width = canvas.width;
          sheet.height = canvas.height;
          const g = sheet.getContext("2d");
          if (g) {
            g.scale(dpr, dpr);
            spec.backdrop(g, width, height);
            paper = sheet;
          }
        }
        current = { key, paper, extra: spec.extra?.(width, height, dpr) ?? null };
        plates = (!spec.backdrop || current.paper) && (!spec.extra || current.extra) ? current : null;
      }
      if (gl && ready && current?.paper) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, current.paper);
      if (gl && ready && current?.extra) {
        gl.activeTexture(gl.TEXTURE1);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, current.extra);
        gl.activeTexture(gl.TEXTURE0);
      }
      render();
    };
    const lost = (event: Event) => {
      event.preventDefault();
      cancelResize();
      fallback();
    };
    const restored = () => {
      initialize();
      if (ready) {
        resize();
        if (flowTarget || flow || bloom.age >= 0) api.wake();
      }
    };
    if (api.layer.hasAttribute("data-chat-scene") || dial) {
      canvas.addEventListener("webglcontextlost", lost);
      canvas.addEventListener("webglcontextrestored", restored);
    }
    const sizes = gl && new ResizeObserver(() => resize());
    sizes?.observe(api.layer);

    const roll = (settle: number) => {
      flowTarget = 1;
      settleAt = settle;
      if (ready) api.wake();
    };
    // The part of the reply in view; a reply out of view or gone blooms from the foot of the chat.
    const bloomFrom = (at?: Element) => {
      const r = at?.isConnected ? api.rectIn(at) : null;
      const top = r ? Math.max(r.y, 0) : 0;
      const bottom = r ? Math.min(r.y + r.h, height) : 0;
      return r && r.w > 0 && bottom > top ? { x: r.cx, y: (top + bottom) / 2, age: 0 } : { x: width / 2, y: height - 120, age: 0 };
    };

    live++;
    return {
      frame(t: number, dt: number) {
        if (!ready) return false;
        const k = dial && !width ? 0 : dt / 1000;
        if ((settleAt >= 0 && t >= settleAt) || t >= capAt) {
          flowTarget = 0;
          settleAt = -1;
          capAt = Infinity;
        }
        flow += (flowTarget - flow) * (1 - Math.exp(-k / (flowTarget > flow ? 0.35 : 0.9)));
        if (flowTarget === 0 && flow < 0.02) flow = 0;
        clock = (clock + k * flow) % spec.period;
        // The bloom keeps its own time, so it plays out at the same pace however fast the flow runs, and never freezes half done.
        if (bloom.age >= 0) bloom.age = bloom.age + k < (spec.bloom ?? 0) ? bloom.age + k : -1;
        render();
        return flowTarget > 0 || flow > 0 || bloom.age >= 0;
      },
      event(event) {
        if (!ready && !gl?.isContextLost()) return;
        if (event.name === "skin" || event.name === "motion") return render();
        if (api.reduced()) return;
        if (event.name === "loop") {
          capAt = Infinity;
          if (dial) flow = 1;
          roll(-1);
        }
        // A send mid-turn must not end the turn's own roll.
        if (event.name === "send" && (flowTarget === 0 || settleAt >= 0)) roll(api.time() + 2600);
        if (event.name === "busy") {
          capAt = api.time() + ROLL_CAP_MS;
          roll(-1);
        }
        if (event.name === "reply") {
          roll(api.time() + 1400);
          if (spec.bloom) bloom = bloomFrom(event.at);
        }
      },
      leave() {
        cancelResize();
        sizes?.disconnect();
      },
      enter(working) {
        if (!ready || gl?.isContextLost()) return false;
        main = api.layer.parentElement;
        main?.setAttribute("data-scene-painted", "");
        flowTarget = 0;
        settleAt = -1;
        capAt = Infinity;
        bloom.age = -1;
        if (!working) flow = 0;
        first = true;
        sizes?.observe(api.layer);
        return true;
      },
      dispose() {
        cancelResize();
        canvas.removeEventListener("webglcontextlost", lost);
        canvas.removeEventListener("webglcontextrestored", restored);
        sizes?.disconnect();
        if (--live === 0) plates = null;
        gl?.getExtension("WEBGL_lose_context")?.loseContext();
        canvas.remove();
        main?.removeAttribute("data-scene-painted");
        api.layer.style.background = "";
      },
    } satisfies ReturnType<ChatSceneModule["create"]>;
  }

  // A turn can run for minutes, so it also rests while the window is in the background.
  return { pauseOnBlur: true, shaders: [spec.vertex ?? VERT, spec.frag], create };
}
