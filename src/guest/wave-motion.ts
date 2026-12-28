import wave from "@/scenes/astra-wave";
import { type SceneHost, startScene } from "@/scenes/scene-host";

export function startWave(layer: HTMLElement): SceneHost | undefined {
  try {
    // In a frame, and in some in-app browsers, a page in full view never has the focus: only out of view does the wave rest there.
    return startScene(layer, { ...wave, pauseOnBlur: document.hasFocus() }, document.documentElement, layer);
  } catch {
    // A canvas that was never drawn is black over the still picture.
    layer.replaceChildren();
    return undefined;
  }
}
