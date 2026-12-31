import { expect, it } from "vitest";

import { frameOf, spotOf } from "./spot";

const rect = (left: number, top: number, right: number, bottom: number) => ({ left, right, top, bottom, width: right - left, height: bottom - top });
type Rect = ReturnType<typeof rect>;
const CHATS: [string, Rect, Rect, Rect, Rect][] = [
  ["on a PC", rect(320, 32, 1440, 900), rect(320, 104, 1440, 808), rect(420, 161, 1340, 727), rect(448, 161, 757, 727)],
  ["in a wide window", rect(320, 32, 1920, 1080), rect(320, 104, 1920, 988), rect(660, 161, 1580, 731), rect(688, 161, 997, 731)],
  ["in a low window", rect(320, 32, 960, 600), rect(320, 104, 960, 508), rect(340, 161, 940, 427), rect(358, 161, 667, 427)],
  ["on a phone", rect(0, 0, 390, 844), rect(0, 60, 390, 752), rect(20, 117, 370, 695), rect(20, 345, 370, 695)],
  ["on a low phone", rect(0, 0, 390, 664), rect(0, 60, 390, 572), rect(20, 60, 370, 562), rect(20, 224, 370, 562)],
];

it.each(CHATS)("ends the picture softly %s inside what the transcript shows", (_, chat, shown, card, list) => {
  const { edge, head } = spotOf(chat, shown, card, list);
  const y = (share: number) => chat.top + share * chat.height;
  expect(y(head[0])).toBeGreaterThanOrEqual(shown.top - 0.01);
  expect(y(edge[3])).toBeLessThanOrEqual(shown.bottom + 0.01);
  expect((head[1] - head[0]) * chat.height).toBeGreaterThan(11);
  expect((edge[3] - edge[2]) * chat.height).toBeGreaterThan(27);
});

it.each(CHATS)("fades the light canvas %s on every side that ends inside the chat, as the glass does", (_, chat, shown, card, list) => {
  const spot = spotOf(chat, shown, card, list);
  const { cut: [left, top, wide, high], fades } = frameOf(spot, chat.width, chat.height);
  const inside = [left > 0, left + wide < 1, top > 0, top + high < 1];
  fades.forEach((fade, side) => expect(fade > 0).toBe(inside[side]));
  expect(top).toBeGreaterThanOrEqual(spot.head[0]);
  expect(top + high).toBeLessThanOrEqual(spot.edge[3] + 1e-9);
  if (fades[0]) expect([left, left + wide * fades[0]].map((x) => x.toFixed(3))).toEqual(spot.edge.slice(0, 2).map((x) => x.toFixed(3)));
  // the picture at rest stands clear of the right and the lower fade
  if (fades[1]) expect(left + wide * (1 - fades[1])).toBeGreaterThan(spot.box[1]);
  if (list.width < card.width - 40) expect(top + high * (1 - fades[3])).toBeGreaterThan(spot.box[3]);
});

const SMALL: typeof CHATS = [
  CHATS[2],
  ["in a small window", rect(320, 32, 853, 480), rect(320, 104, 853, 388), rect(340, 104, 833, 370), rect(358, 104, 667, 370)],
  ["in a small narrow window", rect(320, 32, 800, 520), rect(320, 104, 800, 428), rect(340, 104, 780, 370), rect(358, 104, 667, 370)],
];
it.each(SMALL)("keeps the picture %s clear of the words, also in flight", (_, chat, shown, card, list) => {
  const { box, edge } = spotOf(chat, shown, card, list);
  const x = (share: number) => chat.left + share * chat.width;
  expect(x(edge[0])).toBeGreaterThanOrEqual(list.right - 14);
  expect(x(box[0])).toBeGreaterThanOrEqual(x(edge[1]));
});
