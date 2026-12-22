// The animated backdrop of the scene themes. Each scene is its own lazy chunk,
// so other themes load and run none of it.
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { SKINS, SKIN_CHANGE_EVENT, type SkinId } from "@/lib/skins";
import { startScene, type ChatSceneModule, type SceneHost, type SceneModule } from "@/scenes/scene-host";
import { useWaveCovered, useWaveReady } from "./use-wave-ready";
import "@/scenes/scenes.css";

export type SceneId = "astra" | "lagoon" | "snow" | "neon-grid" | "samurai-ink" | "night-rain" | "warp" | "circuit" | "glass-waves" | "event-horizon" | "sky-palace";

const SCENE_SKINS: Partial<Record<SkinId, SceneId>> = { astra: "astra", "astra-dark": "astra", lagoon: "lagoon", "lagoon-night": "lagoon", snow: "snow", "snow-night": "snow", "neon-grid": "neon-grid",
  "samurai-ink": "samurai-ink", "night-rain": "night-rain", warp: "warp", circuit: "circuit", "glass-waves": "glass-waves", "event-horizon": "event-horizon", "sky-palace": "sky-palace" };
const LOAD = {
  astra: () => import("@/scenes/astra-wave"),
  lagoon: () => import("@/scenes/lagoon"),
  snow: () => import("@/scenes/snow"),
  "neon-grid": () => import("@/scenes/neon-grid"),
  "samurai-ink": () => import("@/scenes/samurai-ink"),
  "night-rain": () => import("@/scenes/night-rain"),
  warp: () => import("@/scenes/warp"),
  circuit: () => import("@/scenes/circuit"),
  "glass-waves": () => import("@/scenes/glass-waves"),
  "event-horizon": () => import("@/scenes/event-horizon"),
  "sky-palace": () => import("@/scenes/sky-palace"),
} satisfies Record<SceneId, () => Promise<{ default: ChatSceneModule }>>;
const BUBBLES = '[data-orbit-message="bot"] [data-orbit-message-content]';

export const sceneOf = (skin: SkinId): SceneId | undefined => SCENE_SKINS[skin];
const loaded: Partial<Record<SceneId, SceneModule>> = {};
export const loadScene = (scene: SceneId): Promise<SceneModule> => LOAD[scene]().then((module) => (loaded[scene] = module.default));

const skinNow = () => SKINS.find(({ id }) => id === document.documentElement.dataset.skin)?.id;

// Scenes whose chat closed. The next chat takes the last one over before it first paints, so a switch never
// shows a bare page. At most two chats are open at once (a phone swipe), so there are never more than two scenes.
let resting: { scene: SceneId; host: SceneHost }[] = [];

function openScene(scene: SceneId, module: SceneModule, layer: HTMLElement, working: boolean): SceneHost {
  for (let last = resting.pop(); last; last = resting.pop()) {
    if (last.scene === scene && last.host.enter(layer, working)) return last.host;
    last.host.stop();
  }
  return startScene(layer, module);
}

function closeScene(scene: SceneId, host: SceneHost) {
  const skin = skinNow();
  if (skin && sceneOf(skin) === scene && host.leave()) resting.push({ scene, host });
  else host.stop();
}

// A pick owes one play in the next visible chat. The startup apply follows no skin, so it is not a pick.
let applied = globalThis.document?.documentElement.dataset.skin;
let owed: SceneId | undefined;
globalThis.window?.addEventListener?.(SKIN_CHANGE_EVENT, () => {
  const skin = skinNow();
  const scene = skin && sceneOf(skin);
  for (const { host } of resting.filter((each) => each.scene !== scene)) host.stop();
  resting = resting.filter((each) => each.scene === scene);
  if (applied && skin && skin !== applied) owed = sceneOf(skin);
  applied = skin;
});

/** The reply's burst from the last reply. Mid-turn that would settle the scene early, so the turn's own start plays again. */
function playOwed(host: SceneHost, scene: SceneId, layer: HTMLElement, turn: { working: boolean; hidden: boolean }) {
  if (turn.hidden || owed !== scene) return;
  owed = undefined;
  const frame = layer.parentElement?.querySelector("[data-orbit-composer-frame]") ?? undefined;
  const bubbles = layer.parentElement?.querySelectorAll(BUBBLES);
  if (!turn.working) host.emit({ name: "reply", at: bubbles?.[bubbles.length - 1] ?? frame });
  else {
    if (frame) host.emit({ name: "send", at: frame });
    // Snow rests 30s into a turn, and only busy wakes it.
    host.emit({ name: "busy" });
  }
}

type Props = { scene: SceneId; skin: SkinId; working: boolean; threadId: string; hidden: boolean; sendRef: RefObject<(() => void) | null> };

/** sendRef is filled with this chat's send trigger; the only one besides the turn ending. */
export function ChatScene({ scene, skin, working, threadId, hidden, sendRef }: Props) {
  const layer = useRef<HTMLDivElement>(null);
  const host = useRef<SceneHost | null>(null);
  const wave = scene === "astra";
  const picker = useWaveCovered(wave);
  const covered = hidden || picker;
  const turn = useRef({ working, threadId, hidden: covered });
  const ready = useWaveReady(wave, Boolean(loaded.astra)) || !wave;
  const drawnSkin = useRef(skin);

  // A layout effect: the closing chat's scene is free by now, and this chat has not painted yet.
  useLayoutEffect(() => {
    if (!ready) return;
    let live = true;
    let started: SceneHost | undefined;
    turn.current = { working, threadId, hidden: covered };
    drawnSkin.current = skin;
    const start = (module: SceneModule) => {
      if (!live || !layer.current) return;
      started = host.current = openScene(scene, module, layer.current, turn.current.working);
      if (turn.current.working) started.emit({ name: "busy" });
      playOwed(started, scene, layer.current, turn.current);
    };
    const module = loaded[scene];
    if (module) start(module);
    else void loadScene(scene).then(start);
    return () => {
      live = false;
      if (started) closeScene(scene, started);
      host.current = null;
    };
  }, [scene, ready]);

  useEffect(() => {
    if (drawnSkin.current === skin) return;
    drawnSkin.current = skin;
    host.current?.emit({ name: "skin" });
  }, [skin]);

  useEffect(() => {
    sendRef.current = () => {
      const frame = layer.current?.parentElement?.querySelector("[data-orbit-composer-frame]");
      if (frame) host.current?.emit({ name: "send", at: frame });
    };
    return () => {
      sendRef.current = null;
    };
  }, [sendRef]);

  useEffect(() => {
    const was = turn.current;
    turn.current = { working, threadId, hidden: covered };
    const h = host.current;
    if (!h || !layer.current) return;
    if (was.working !== working) {
      const bubbles = was.threadId === threadId ? layer.current.parentElement?.querySelectorAll(BUBBLES) : undefined;
      h.emit(working ? { name: "busy" } : { name: "reply", at: bubbles?.[bubbles.length - 1] });
    }
    playOwed(h, scene, layer.current, turn.current);
  }, [working, threadId, covered, skin, scene]);

  return <div ref={layer} data-chat-scene="" data-covered={wave && covered || undefined} aria-hidden="true" />;
}
