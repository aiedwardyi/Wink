// The real things that run into the glass: photos, a page, a newspaper, a game. Everything in them is made up.
import { pen } from "./drawings";
import { clamp } from "./maths";
import type { RoomId } from "./rooms";

type Crop = [number, number, number, number];
export type FilmWords = { cafe: string; paper: string };
type Photos = Record<string, ImageBitmap>;
type Film = {
  needs(day: boolean, phone: boolean): string[];
  /** One picture after the other, so that each can take a frame of its own. */
  pictures(photos: Photos, day: boolean, phone: boolean, words: FilmWords): [key: string, draw: () => HTMLCanvasElement][];
};

const FILES = import.meta.glob<string>("../../assets/start-page/*.webp", { eager: true, query: "?url", import: "default" });
const loaded = new Map<string, Promise<ImageBitmap>>();
/** From a file the browser unpacks a picture beside the page. An image element is unpacked by the page itself, at the first draw. */
export function photo(name: string): Promise<ImageBitmap> {
  let image = loaded.get(name);
  if (!image) {
    image = fetch(FILES[`../../assets/start-page/${name}.webp`]).then((file) => file.blob()).then((file) => createImageBitmap(file));
    image.catch(() => loaded.delete(name));
    loaded.set(name, image);
  }
  return image;
}
/** Unpacked pictures are large: they go with the page. */
export const dropPhotos = () => loaded.clear();

/** The part of the background each window in the glass shows; a picture lies in the same part of its own sheet. */
export const CROP = {
  hero: [0, 0.2, 1, 0.55],
  tiles: [[0, 0.34, 0.34, 0.3], [0.62, 0.3, 0.36, 0.3], [0.3, 0.5, 0.36, 0.3]],
  hand: [0.2, 0.02, 0.5, 0.94],
  desk: [0, 0.1, 1, 0.62],
  sheet: [0.3, 0.2, 0.4, 0.52],
  gift: [0.2, 0.3, 0.5, 0.31],
  game: [0, 0.1, 1, 0.72],
  night: [0, 0.15, 1, 0.59],
  read: [0, 0.15, 1, 0.6],
} satisfies Record<string, Crop | Crop[]>;

// The best part of a photo: its share of the width and height, its right edge and its middle.
const WHOLE: Crop = [1, 1, 1, 0.5];
const CAFE = { "cafe-morning": [0.708, 0.734, 0.998, 0.515], "cafe-dusk": [0.65, 0.676, 0.976, 0.625] } satisfies Record<string, Crop>;

function cover(g: CanvasRenderingContext2D, image: ImageBitmap, x: number, y: number, w: number, h: number, part = WHOLE) {
  const { width: W, height: H } = image;
  const s = Math.max(w / W, h / H, Math.min(w / (part[0] * W), h / (part[1] * H)));
  g.drawImage(image, x - clamp(part[2] * W * s - w, 0, W * s - w), y - clamp(part[3] * H * s - h / 2, 0, H * s - h), W * s, H * s);
}
function lay(g: CanvasRenderingContext2D, image: ImageBitmap, x: number, y: number, w: number, h: number, part?: Crop) {
  g.save();
  g.beginPath();
  g.rect(x, y, w, h);
  g.clip();
  cover(g, image, x, y, w, h, part);
  g.restore();
}
function lines(g: CanvasRenderingContext2D, color: string, x: number, y: number, w: number, count: number, gap: number, thick: number) {
  g.fillStyle = color;
  for (let i = 0; i < count; i++) g.fillRect(x, y + i * gap, w * (i === count - 1 ? 0.62 : 1), thick);
}
function sheet(w: number, h: number, crop: number[], paint: (g: CanvasRenderingContext2D, w: number, h: number) => void): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const g = pen(canvas);
  g.translate(crop[0] * w, crop[1] * h);
  paint(g, crop[2] * w, crop[3] * h);
  return canvas;
}

const cafe = (day: boolean) => (day ? "cafe-morning" : "cafe-dusk");
const DRINKS = ["flat-white", "tea", "croissant"];

export const FILMS: Record<RoomId, Film> = {
  make: {
    needs: (day) => [cafe(day), ...DRINKS],
    pictures: (photos, day) => {
      const key = day ? "page-day" : "page-night";
      const front = photos[cafe(day)];
      return [
        ...DRINKS.map((name, i): [string, () => HTMLCanvasElement] => [`${key}-${i}`, () => sheet(752, 380, CROP.tiles[i], (g, w, h) => cover(g, photos[name], 0, 0, w, h))]),
        [key, () => sheet(1024, 664, CROP.hero, (g, w, h) => cover(g, front, 0, 0, w, h, CAFE[cafe(day)]))],
      ];
    },
  },

  phone: {
    needs: (day) => [cafe(day), ...DRINKS],
    pictures: (photos, day, phone, words) => {
      const front = photos[cafe(day)];
      if (!phone) return [[day ? "hand-day" : "hand-night", () => sheet(1024, 1024, CROP.hand, (g, w, h) => {
        g.fillStyle = "#faf4e9";
        g.fillRect(0, 0, w, h);
        lay(g, front, 0, 0, w, h * 0.5, [0.52, 0.9, 0.98, 0.55]);
        g.font = "600 62px Georgia, serif";
        g.fillStyle = "#34251a";
        g.fillText(words.cafe, 34, h * 0.5 + 84);
        DRINKS.forEach((name, i) => {
          const y = h * 0.5 + 122 + i * 116;
          lay(g, photos[name], 34, y, 130, 96);
          lines(g, "#a99b89", 190, y + 24, 180, 2, 26, 9);
          g.fillStyle = "#b8481f";
          g.beginPath();
          g.roundRect(w - 118, y + 24, 86, 48, 12);
          g.fill();
        });
      })]];
      return [
        [day ? "desk-day" : "desk-night", () => sheet(1024, 1032, CROP.desk, (g, w, h) => {
          lay(g, front, 0, 0, w, h, [0.9, 0.9, 0.96, 0.5]);
          ["flat-white", "croissant", "tea"].forEach((name, i) => {
            const [x, y, wide] = [w * (0.115 + i * 0.216), h * 0.2, w * 0.12];
            g.save();
            g.fillStyle = "#fdfbf6";
            g.shadowColor = "#0009";
            g.shadowBlur = 22;
            g.shadowOffsetY = 8;
            g.fillRect(x, y, wide, h * 0.27);
            g.restore();
            lay(g, photos[name], x + 8, y + 8, wide - 16, h * 0.12);
            lines(g, "#8b8276", x + 12, y + h * 0.155, wide - 24, 5, 14, 4);
          });
          g.fillStyle = "#14181fdd";
          g.fillRect(0, h * 0.92, w, h * 0.08);
        })],
        ["sheet", () => sheet(1024, 1024, CROP.sheet, (g, w, h) => {
          g.fillStyle = "#fdfbf6";
          g.fillRect(0, 0, w, h);
          lay(g, photos["flat-white"], 22, 22, w - 44, h * 0.48);
          lines(g, "#8b8276", 30, h * 0.58, w - 60, 6, 34, 9);
        })],
      ];
    },
  },

  friend: {
    needs: () => ["tart"],
    pictures: (photos) => [["gift", () => sheet(1024, 1024, CROP.gift, (g, w, h) => lay(g, photos.tart, 0, 0, w, h, [0.9, 0.9, 0.94, 0.46]))]],
  },

  duo: {
    needs: () => ["fox-game"],
    pictures: (photos) => [["game", () => sheet(1024, 827, CROP.game, (g, w, h) => {
      g.imageSmoothingEnabled = false;
      g.drawImage(photos["fox-game"], 0, 0, w, h);
    })]],
  },

  brain: {
    needs: () => ["night"],
    pictures: (photos) => [["dark", () => sheet(1024, 1022, CROP.night, (g, w, h) => lay(g, photos.night, 0, 0, w, h, [0.82, 0.9, 1, 0.52]))]],
  },

  point: {
    needs: () => ["heron"],
    pictures: (photos, _day, phone, words) => phone
      ? [["snap", () => sheet(1024, 1017, CROP.read, (g, w, h) => lay(g, photos.heron, 0, 0, w, h, [1, 0.74, 1, 0.37]))]]
      : [["news", () => sheet(1024, 1017, CROP.read, (g, w, h) => {
        g.fillStyle = "#f4eddf";
        g.fillRect(0, 0, w, h);
        g.font = "700 74px Georgia, serif";
        g.fillStyle = "#2a211a";
        g.textAlign = "center";
        g.fillText(words.paper, w / 2, 84);
        g.fillRect(40, 112, w - 80, 3);
        lay(g, photos.heron, 40, 136, w * 0.47, h - 176, [0.8, 0.9, 0.86, 0.36]);
        lines(g, "#2a211a", w * 0.55, 142, w * 0.4, 2, 34, 17);
        lines(g, "#8d8272", w * 0.55, 226, w * 0.19, 14, 23, 7);
        lines(g, "#8d8272", w * 0.77, 226, w * 0.18, 14, 23, 7);
      })]],
  },
};
