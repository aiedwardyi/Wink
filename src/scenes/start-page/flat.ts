// The same rooms on a PC without a graphics card: pictures that were drawn once are only moved, which the processor can do smoothly.
import { pen } from "./drawings";
import { photo } from "./films";
import type { Skin } from "./glass";
import { clamp, lerp, outCubic, smooth, type Mat } from "./maths";
import type { Four } from "./spot";

const WIDE = 7.4;
const HIGH = 5.323;

function tinted(image: ImageBitmap, color: string) {
  const sheet = document.createElement("canvas");
  sheet.width = image.width;
  sheet.height = image.height;
  const paint = sheet.getContext("2d", { willReadFrequently: true });
  if (paint) paint.filter = color;
  paint?.drawImage(image, 0, 0);
  return sheet;
}

export function createFlat(canvas: HTMLCanvasElement, ready: () => void) {
  const g = pen(canvas, true);
  const plates = new Map<string, HTMLCanvasElement | ImageBitmap | null>();
  let tint = "none";

  function plate(name: string) {
    const known = plates.get(name);
    if (known !== undefined) return known;
    plates.set(name, null);
    const color = tint;
    void photo(name).then((image) => {
      if (tint !== color) return;
      plates.set(name, color === "none" ? image : tinted(image, color));
      ready();
    }, () => undefined);
    return null;
  }

  function show(name: string, view: Mat, alpha: number, size: number, drift: [number, number]) {
    const sheet = alpha > 0.01 && plate(name);
    if (!sheet) return;
    const { width: W, height: H } = canvas;
    const at = (x: number) => {
      const w = view[3] * x + view[15];
      return [((view[0] * x + view[12]) / w) * (W / 2), ((view[1] * x + view[13]) / w) * (H / 2), w];
    };
    const [middle, right] = [at(0), at(1)];
    if (middle[2] < 0.3) return;
    const unit = Math.hypot(right[0] - middle[0], right[1] - middle[1]) * size;
    g.globalAlpha = Math.min(1, alpha);
    g.drawImage(sheet, W / 2 + middle[0] + unit * (drift[0] - WIDE / 2), H / 2 - middle[1] + unit * (drift[1] - HIGH / 2), unit * WIDE, unit * HIGH);
  }

  return {
    /** With `ground` it brings its part of the background along. */
    begin(skin: Skin, ground: [number, number, number, number] | null) {
      if (tint !== skin.tint) plates.clear();
      tint = skin.tint;
      g.globalAlpha = 1;
      g.clearRect(0, 0, canvas.width, canvas.height);
      const wave = ground && plate(skin.day ? "light-wave" : "dark-wave");
      if (ground && wave) g.drawImage(wave, ground[0] * wave.width, ground[1] * wave.height, ground[2] * wave.width, ground[3] * wave.height, 0, 0, canvas.width, canvas.height);
    },
    room(name: string, view: Mat, alpha: number, seconds: number, drift: [number, number]) {
      const e = outCubic(clamp(seconds / 0.5));
      const film = smooth(1.3, 2, seconds);
      const size = lerp(0.95, 1, e);
      if (film < 0.99) show(`${name}-glass`, view, alpha * e, size, drift);
      show(name, view, alpha * e * film, size, drift);
    },
    rim([left, right, top, bottom]: Four) {
      const { width: W, height: H } = canvas;
      const side = (x0: number, y0: number, x1: number, y1: number) => {
        if (x0 === x1 && y0 === y1) return;
        const shade = g.createLinearGradient(x0, y0, x1, y1);
        for (const at of [0, 0.25, 0.5, 0.75, 1]) shade.addColorStop(at, `rgb(0 0 0 / ${1 - smooth(0, 1, at)})`);
        g.fillStyle = shade;
        g.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0) || W, Math.abs(y1 - y0) || H);
      };
      g.globalAlpha = 1;
      g.globalCompositeOperation = "destination-out";
      side(0, 0, left * W, 0);
      side(W, 0, W - right * W, 0);
      side(0, 0, 0, top * H);
      side(0, H, 0, H - bottom * H);
      g.globalCompositeOperation = "source-over";
    },
    load: (names: string[]) => names.forEach(plate),
  };
}
