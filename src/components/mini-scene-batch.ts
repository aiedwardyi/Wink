import type { SceneModule } from "@/scenes/scene-host";
import { loadScene, type SceneId } from "./ChatScene";

type Tile = { scene: SceneId; /** Builds the scene and plays it. */ start(module: SceneModule): void };

let queue: Tile[] = [];
let frame = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
const open = new Map<Tile, AbortController | undefined>();
/** Shaders prepared since the page loaded: the browser keeps their programs. */
const made = new WeakSet<readonly string[]>();
// Right after a frame: begun just before one, a build and that frame's own work add up to a hitch. The limit: beside a running animation a phone is never idle. Safari has no idle moments, a task is its pause.
const idle = () => new Promise<unknown>((done) => (window.requestIdleCallback ? requestAnimationFrame(() => window.requestIdleCallback(done, { timeout: 1 })) : setTimeout(done)));
const inSight = ({ scene }: Tile) => [...document.querySelectorAll(`[data-mini-scene="${scene}"]`)].some((layer) => {
  const { top, bottom } = layer.getBoundingClientRect();
  return bottom > 0 && top < window.innerHeight;
});

async function flush() {
  const batch = queue;
  queue = [];
  const page = new AbortController();
  for (const tile of batch) open.set(tile, page);
  let scrolling: boolean | undefined;
  // Without `scrollend` (older Safari) a scroll could hold the tiles up for good.
  if ("onscrollend" in window) for (const type of ["scroll", "scrollend"]) window.addEventListener(type, () => (scrolling = type === "scroll"), { capture: true, passive: true, signal: page.signal });
  const loads = new Map<SceneId, Promise<unknown>>();
  const landed = new Map<SceneId, SceneModule | undefined>();
  for (const { scene } of batch) if (!loads.has(scene)) loads.set(scene, loadScene(scene).catch(() => undefined).then((module) => { landed.set(scene, module); loads.delete(scene); }));
  const opening = [...open.values()].every((of) => of === page);
  for (let left = batch; (left = left.filter((tile) => open.has(tile) && (loads.has(tile.scene) || landed.get(tile.scene)))).length; ) {
    // No tile waits for another's download.
    const ready = left.filter(({ scene }) => landed.has(scene));
    if (!ready.length) {
      await Promise.race(loads.values());
      // Scenes at hand come a task apart; built apart, one's first frame would hold up the next.
      await Promise.race([Promise.all(loads.values()), idle()]);
      continue;
    }
    const fresh = new Set(ready.map(({ scene }) => landed.get(scene)!.shaders).filter((shaders) => shaders !== undefined).filter((shaders) => !made.has(shaders)));
    if (fresh.size) {
      await compile([...fresh], page.signal);
      if (!page.signal.aborted) for (const shaders of fresh) made.add(shaders);
      continue;
    }
    // Themes itself opens and was not scrolled yet: no motion that a build could hold up. More themes opens under tiles that move.
    const now = opening && scrolling === undefined ? ready.filter(inSight) : [];
    if (!now.length) {
      for (await idle(); scrolling && !page.signal.aborted; await idle()) await new Promise((done) => {
        window.addEventListener("scrollend", done, { capture: true, once: true, signal: page.signal });
        page.signal.addEventListener("abort", done, { once: true });
      });
      now.push(ready.find(inSight) ?? ready[0]!);
    }
    for (const tile of now) if (open.has(tile)) tile.start(landed.get(tile.scene)!);
    left = left.filter((tile) => !now.includes(tile));
  }
  page.abort();
}

/** Beside the page and all at once: a tile then finds its program in the browser's cache, where compiling it would hold a frame up. */
async function compile(scenes: (readonly string[])[], closed: AbortSignal) {
  // Safari keeps no program for another canvas: compiled here, it would compile twice.
  if (!window.requestIdleCallback) return;
  const gl = scenes.length && !closed.aborted ? document.createElement("canvas").getContext("webgl", { powerPreference: "low-power", failIfMajorPerformanceCaveat: true }) : null;
  const beside = gl?.getExtension("KHR_parallel_shader_compile");
  if (!gl || !beside) return gl?.getExtension("WEBGL_lose_context")?.loseContext();
  const programs = scenes.map((shaders) => {
    const program = gl.createProgram();
    shaders.forEach((source, i) => {
      const shader = gl.createShader(i ? gl.FRAGMENT_SHADER : gl.VERTEX_SHADER)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    });
    gl.linkProgram(program);
    return program;
  });
  while (!closed.aborted && !gl.isContextLost() && programs.some((program) => !gl.getProgramParameter(program, beside.COMPLETION_STATUS_KHR))) await idle();
  gl.getExtension("WEBGL_lose_context")?.loseContext();
}

/** Tiles in sight as Themes opens start in one task, so their loops share a first frame; the others one by one while nobody scrolls. Returns the cancel. */
export function startTogether(tile: Tile): () => void {
  open.set(tile, undefined);
  queue.push(tile);
  void loadScene(tile.scene).catch(() => undefined);
  // After the first paint: a first shader compile must not hold up opening Themes.
  if (!frame && timer === undefined) frame = requestAnimationFrame(() => { frame = 0; timer = setTimeout(() => { timer = undefined; void flush(); }, 0); });
  return () => {
    const page = open.get(tile);
    open.delete(tile);
    if (![...open.values()].includes(page)) page?.abort();
    queue = queue.filter((queued) => queued !== tile);
    if (queue.length) return;
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    frame = 0;
    timer = undefined;
  };
}
