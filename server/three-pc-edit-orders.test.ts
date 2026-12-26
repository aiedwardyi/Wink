import { afterEach, describe, it } from "vitest";

import { life, MIXES } from "./testing/edit-orders.ts";
import { closeTwoPcs } from "./testing/two-pcs.ts";

afterEach(closeTwoPcs);

/** Every order of the numbers below `n`. */
const ordersOf = (n: number): number[][] => n ? ordersOf(n - 1).flatMap((order) => Array.from({ length: n }, (_, at) => [...order.slice(0, at), n - 1, ...order.slice(at)])) : [[]];
describe("a corrected message and a line of the other PC, in every order", { timeout: 300_000 }, () => {
  it.each(ordersOf(3))("with three PCs, in the order %i %i %i", async (...arrival) => {
    for (const from of [0, 3]) await Promise.all(MIXES.slice(from, from + 3).map((steps) => life(steps, 0, arrival)));
  });
});
