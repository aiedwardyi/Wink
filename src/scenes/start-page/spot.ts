export type Four = [number, number, number, number];
/** Shares of the chat's width and height: left, right, top and bottom of the picture, where it fades before the words and at the foot, and where under the header. */
export type Spot = { box: Four; edge: Four; head: [number, number] };
export const NONE: Four = [0, 0, 0, 0];
export const PAGE: Spot = { box: [0, 1, 0, 1], edge: [-2, -1, 2, 3], head: [-2, -1] };

type Rect = Pick<DOMRect, "left" | "right" | "top" | "bottom" | "width" | "height">;

/** The picture beside the words or over them. The transcript cuts off what is larger, so it is gone before the transcript ends. */
export function spotOf(chat: Rect, shown: Rect, card: Rect, list: Rect): Spot {
  const x = (px: number) => (px - chat.left) / chat.width;
  const y = (px: number) => (px - chat.top) / chat.height;
  const head: Spot["head"] = [y(shown.top), y(shown.top + Math.max(12, Math.min(32, card.top - shown.top)))];
  // In a small window the words need the whole list, so the picture is gone before it.
  const [from, fade0, fade1] = card.width > 740 ? [10, -190, -30] : [24, -12, 8];
  return list.width > card.width - 40
    ? { box: [0, 1, y(card.top - 6), y(list.top - 10)], edge: [-2, -1, y(list.top - 4), y(list.top + 90)], head }
    : { box: [x(list.right + from), x(Math.min(chat.right - 16, card.right + 60)), y(card.top), y(card.bottom)], edge: [x(list.right + fade0), x(list.right + fade1), y(shown.bottom - 28), y(shown.bottom)], head };
}

/** At rest a picture stands over its box by this share at most; beyond it the light canvas ends softly over so many pixels. */
const OVER = 0.05;
const SOFT = 84;

/** The part of the chat the light canvas covers, and the share of it that fades on each side: on its way from room to room a picture is larger than the canvas. */
export function frameOf({ box: [x0, x1, y0, y1], edge: [words0, words1, foot0, foot1], head: [head0, head1] }: Spot, W: number, H: number): { cut: Four; fades: Four } {
  const [x, y] = [OVER * (x1 - x0), OVER * (y1 - y0)];
  const [left, right] = [Math.max(0, words0), Math.min(1, x1 + x + SOFT / W)];
  const [top, bottom] = [Math.max(head0, y0 - y - SOFT / H), Math.min(foot1, y1 + y + SOFT / H)];
  const [w, h] = [right - left, bottom - top];
  return {
    cut: [left, top, w, h],
    fades: [left > 0 ? (words1 - words0) / w : 0, right < 1 ? SOFT / W / w : 0, (top > head0 ? SOFT / H : head1 - head0) / h, (bottom < foot1 ? SOFT / H : foot1 - foot0) / h],
  };
}
