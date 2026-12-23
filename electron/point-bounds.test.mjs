import { expect, it } from "vitest";
import { cardBounds, cardRoom } from "./point-bounds.mjs";

const area = { x: 0, y: 0, width: 2560, height: 1392 };
const cap = Math.floor(1392 * 0.6);

it.each([
  ["below, with room under it, grows down", { y: 288, height: 400 }, false, 288],
  ["below, at the bottom edge, grows up once the room under it is used", { y: 988, height: 428 }, false, 1416 - cap],
  ["above, with room over it, grows up", { y: 800, height: 300 }, true, 1100 - cap],
  ["above, at the top edge, grows down once the room over it is used", { y: 0, height: 300 }, true, 0],
])("takes the whole cap while hidden when %s, and keeps the box where it was", (_case, window, above, top) => {
  const { bounds, shift } = cardRoom({ x: 40, width: 512, ...window }, above, area);
  expect(bounds).toEqual({ x: 40, y: top, width: 512, height: cap });
  // The box hangs from the same edge, the spacer under or over it holds the difference.
  expect(above ? bounds.y + bounds.height - shift : bounds.y + shift).toBe(above ? window.y + window.height : window.y);});

it("never shrinks a window already past the cap", () => {
  const window = { x: 0, y: 100, width: 512, height: 900 };
  expect(cardRoom(window, false, area)).toEqual({ bounds: window, shift: 0 });
  expect(cardRoom(window, true, area)).toEqual({ bounds: window, shift: 0 });
});

it("keeps only the shadow a placement already put past the edge, on any monitor and scale", () => {
  for (const scale of [1, 1.25, 1.5, 2]) {
    const screen = { x: -1920, y: -100, width: 1920, height: 1080 };
    const dips = { x: -1600, y: -80, width: Math.floor(1920 / scale), height: Math.floor(1080 / scale) };
    for (const [x, y] of [[0, 0], [1919, 0], [0, 1079], [1919, 1079], [960, 540], [960, 900], [960, 200]]) {
      const spot = { x: screen.x + x, y: screen.y + y };
      const dip = { x: dips.x + Math.round(x / scale), y: dips.y + Math.round(y / scale) };
      for (const marked of [false, true]) {
        const rect = { x: spot.x - 60, y: spot.y - 16, width: 190, height: 34 };
        const placed = cardBounds({ area: screen, scale, spot, rect, marked }, dip);
        const { bounds, shift } = cardRoom(placed.bounds, placed.above, dips);
        expect(bounds.height).toBe(Math.max(placed.bounds.height, Math.floor(dips.height * 0.6)));
        expect(shift).toBeGreaterThanOrEqual(0);
        expect(bounds.y).toBeGreaterThanOrEqual(Math.min(placed.bounds.y, dips.y));
        expect(bounds.y + bounds.height).toBeLessThanOrEqual(Math.max(placed.bounds.y + placed.bounds.height, dips.y + dips.height));
      }
    }
  }
});
