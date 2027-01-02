import { hex } from "../terminal-appearance";

// Machado et al. 2009, on linear RGB
const EYES = {
  "every eye": [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  "red-blind": [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  "green-blind": [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]],
  "blue-blind": [[1.255528, -0.076749, -0.178779], [-0.078411, 0.930809, 0.147602], [0.004733, 0.691367, 0.3039]],
};
const TO_LMS = [[0.4122214708, 0.5363325363, 0.0514459929], [0.2119034982, 0.6806995451, 0.1073969566], [0.0883024619, 0.2817188376, 0.6299787005]];
const TO_OKLAB = [[0.2104542553, 0.793617785, -0.0040720468], [1.9779984951, -2.428592205, 0.4505937099], [0.0259040371, 0.7827717662, -0.808675766]];

const times = (rows: number[][], v: number[]) => rows.map((row) => row.reduce((sum, n, i) => sum + n * v[i]!, 0));

function seen(color: string, eye: number[][]) {
  const linear = hex(color)!.map((c) => (c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const cones = times(TO_LMS, times(eye, linear).map((c) => Math.min(1, Math.max(0, c))));
  return times(TO_OKLAB, cones.map(Math.cbrt));
}

/** One theme's half of a light-dark() color; a plain hex serves both themes. */
export const shade = (color: string, theme: "light" | "dark") => color.startsWith("#") ? color : color.match(/#[\da-f]{6}/g)![theme === "light" ? 0 : 1]!;

/** Who could be taken for `mine`, and by whose eyes: nearer than 15 (OKLab x 100), or than 8 for color-blind ones. */
export function mixUps(mine: string, others: Record<string, string[]>): string[] {
  const found: string[] = [];
  for (const theme of ["light", "dark"] as const) {
    for (const [name, colors] of Object.entries(others)) {
      for (const [eye, matrix] of Object.entries(EYES)) {
        const own = seen(shade(mine, theme), matrix);
        const nearest = Math.min(...colors.map((color) => 100 * Math.hypot(...seen(shade(color, theme), matrix).map((v, i) => v - own[i]!))));
        if (nearest < (eye === "every eye" ? 15 : 8)) found.push(`${name} on ${theme}, ${eye}`);
      }
    }
  }
  return found;
}
