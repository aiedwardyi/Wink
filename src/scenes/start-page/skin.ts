// What a skin makes of the glass: its ground, and the turn from the background's blue to the skin's own color.
import { skinColor, type SceneApi } from "../scene-host";
import type { Skin } from "./glass";
import type { Vec3 } from "./maths";

const NIGHT: Vec3 = [0.043, 0.055, 0.098];
const DAY: Vec3 = [0.974, 0.98, 0.992];
const SAME = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const BLUE = (215 * Math.PI) / 180;

/** Turns every hue as far as the blue has to go, and keeps how bright a color is: the same as CSS does with `tint`. */
function turnTo([r, g, b]: Vec3) {
  const angle = Math.atan2(Math.sqrt(3) * (g - b), 2 * r - g - b) - BLUE;
  const strength = Math.min(1, (Math.max(r, g, b) - Math.min(r, g, b)) / Math.max(0.01, Math.max(r, g, b)) / 0.5);
  const [c, s] = [Math.cos(angle) * strength, Math.sin(angle) * strength];
  const [R, G, B] = [0.213, 0.715, 0.072];
  return {
    tint: `hue-rotate(${angle.toFixed(3)}rad) saturate(${strength.toFixed(3)})`,
    hue: [
      R + c * (1 - R) - s * R, R - c * R + s * 0.143, R - c * R - s * (1 - R),
      G - c * G - s * G, G + c * (1 - G) + s * 0.14, G - c * G + s * G,
      B - c * B + s * (1 - B), B - c * B - s * 0.283, B + c * (1 - B) + s * B,
    ],
  };
}

export function skinOf(api: SceneApi): Skin {
  const day = !api.dark();
  const ground = day ? DAY : NIGHT;
  const root = document.documentElement;
  if (api.skin().startsWith("astra")) return { day, ribbon: true, base: ground, hue: SAME, tint: "none" };
  return { day, ribbon: false, base: skinColor(root, "--color-app") ?? ground, ...turnTo(skinColor(root, "--color-accent") ?? ground) };
}
