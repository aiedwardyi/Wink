// A chat scene draws behind the transcript only on events (send, busy, reply)
// and stops itself; a theme tile asks it to loop. The host owns the frame loop
// so no scene can run while the window is hidden, or blurred for scenes that
// ask, or its layer is scrolled out of view, or under reduced motion.
import { reducedMotion } from "@/lib/reduced-motion";

type SceneRect = { x: number; y: number; w: number; h: number; cx: number; cy: number };

export type SceneEvent =
  | { name: "send"; at: Element }
  | { name: "busy" }
  | { name: "reply"; at?: Element }
  | { name: "loop" }
  | { name: "skin" }
  | { name: "motion" };

export type SceneApi = {
  layer: HTMLElement;
  wake(): void;
  /** Loop clock in ms; it only moves while frames run. */
  time(): number;
  reduced(): boolean;
  skin(): string;
  dark(): boolean;
  rectIn(el: Element): SceneRect;
  after(ms: number, fn: () => void): void;
};

type Scene = {
  /** False ends the loop; the last frame stays up as a still. */
  frame(t: number, dt: number): boolean;
  /** Ms to wait before asking for the next frame; none or 0 asks at once. */
  idle?(): number;
  event(event: SceneEvent): void;
  /** Before its chat closes: let go of the layer. With `enter`, the scene can move to the next chat. */
  leave?(): void;
  /** `api.layer` is the next chat's now. At rest unless that chat works; false when the scene cannot draw any more. */
  enter?(working: boolean): boolean;
  dispose(): void;
};

export type SceneModule = { pauseOnBlur: boolean; /** The vertex and the fragment source, so a theme tile's can compile before it is built. */ shaders?: readonly string[]; create(api: SceneApi): Scene };
/** A chat's scene must be able to move: a scene without `leave` and `enter` would leave a bare page on every chat switch. */
export type ChatSceneModule = Omit<SceneModule, "create"> & { create(api: SceneApi): Required<Pick<Scene, "leave" | "enter">> & Scene };

export type SceneHost = {
  emit(event: SceneEvent): void;
  running(): boolean;
  /** Rests off screen until `enter` or `stop`; false when this scene cannot move, so it must be stopped. */
  leave(): boolean;
  /** Goes on in another chat's layer, drawn before that chat first paints; false when it must be stopped. */
  enter(layer: HTMLElement, working: boolean): boolean;
  stop(): void;
};

/** A color of this skin, 0 to 1 each. The build writes #ffffff as #fff. */
export function skinColor(look: Element, name: string): [number, number, number] | undefined {
  const hex = getComputedStyle(look).getPropertyValue(name).trim().match(/^#(?:([\da-f]{2})([\da-f]{2})([\da-f]{2})|([\da-f])([\da-f])([\da-f])$)/i);
  if (!hex) return;
  const part = (n: number) => parseInt(hex[n] ?? hex[n + 3].repeat(2), 16) / 255;
  return [part(1), part(2), part(3)];
}

/** `look` carries the skin; a theme tile is its own, while rest always follows `root`. */
export function startScene(layer: HTMLElement, module: SceneModule, root: HTMLElement = document.documentElement, look: HTMLElement = root): SceneHost {
  let on = false;
  let want = false;
  let raf = 0;
  let idling: ReturnType<typeof setTimeout> | undefined;
  let last = 0;
  let clock = 0;
  let offscreen = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const paused = () => {
    const idle = root.getAttribute("data-orbit-idle");
    return offscreen || api.layer.hasAttribute("data-covered") || idle === "hidden" || (module.pauseOnBlur && idle === "blur");
  };
  const halt = () => {
    if (!on) return;
    on = false;
    cancelAnimationFrame(raf);
    clearTimeout(idling);
  };
  const tick = (now: number) => {
    if (!on) return;
    if (paused()) return halt();
    const dt = Math.min(50, Math.max(0, now - last));
    last = now;
    clock += dt;
    if (!scene.frame(clock, dt)) {
      on = false;
      want = false;
      return;
    }
    // Every frame the page wakes for costs the renderer and GPU process, drawn or not; idling is what saves.
    const wait = scene.idle?.() ?? 0;
    if (wait > 0) idling = setTimeout(() => (raf = requestAnimationFrame(tick)), wait);
    else raf = requestAnimationFrame(tick);
  };
  const wake = () => {
    if (reducedMotion()) return;
    want = true;
    if (on || paused()) return;
    on = true;
    last = performance.now();
    raf = requestAnimationFrame(tick);
  };

  const api: SceneApi = {
    layer,
    wake,
    time: () => clock,
    reduced: () => reducedMotion(),
    skin: () => look.dataset.skin ?? "",
    dark() {
      const c = skinColor(look, "--color-app");
      return !c || 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2] < 0.502;
    },
    rectIn(el) {
      const a = el.getBoundingClientRect();
      const b = api.layer.getBoundingClientRect();
      const x = a.left - b.left;
      const y = a.top - b.top;
      return { x, y, w: a.width, h: a.height, cx: x + a.width / 2, cy: y + a.height / 2 };
    },
    after(ms, fn) {
      const id = setTimeout(() => {
        timers.delete(id);
        fn();
      }, ms);
      timers.add(id);
    },
  };
  const scene = module.create(api);

  const recheck = () => {
    if (paused()) halt();
    else if (want) wake();
  };
  // Same frame as idle-motion's attribute write: the observer runs before the next paint.
  const idle = new MutationObserver(recheck);
  // A theme tile scrolled out of view draws nothing until it is back.
  const view = "IntersectionObserver" in globalThis ? new IntersectionObserver((entries) => {
    offscreen = !entries[entries.length - 1]!.isIntersecting;
    recheck();
  }) : undefined;
  const watch = () => {
    idle.observe(root, { attributes: true, attributeFilter: ["data-orbit-idle"] });
    idle.observe(api.layer, { attributes: true, attributeFilter: ["data-covered"] });
    view?.observe(api.layer);
  };
  watch();
  const motion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  const onMotion = () => {
    if (reducedMotion()) {
      halt();
      want = false;
    }
    scene.event({ name: "motion" });
  };
  motion?.addEventListener?.("change", onMotion);

  const rest = () => {
    halt();
    want = false;
    idle.disconnect();
    view?.disconnect();
    for (const id of timers) clearTimeout(id);
    timers.clear();
  };

  return {
    emit: (event) => scene.event(event),
    running: () => on,
    leave() {
      if (!scene.leave || !scene.enter) return false;
      rest();
      scene.leave();
      return true;
    },
    enter(next, working) {
      next.append(...api.layer.childNodes);
      api.layer = next;
      offscreen = false;
      if (!scene.enter?.(working)) return false;
      watch();
      return true;
    },
    stop() {
      rest();
      motion?.removeEventListener?.("change", onMotion);
      scene.dispose();
    },
  };
}
