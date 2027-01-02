import { afterEach, describe, it } from "vitest";

import { life, MIXES } from "./testing/edit-orders.ts";
import { closeTwoPcs } from "./testing/two-pcs.ts";

afterEach(closeTwoPcs);

describe("a corrected message and a line of the other PC, in every order", { timeout: 300_000 }, () => {
  it.each(MIXES)("with two PCs (%s)", async (steps) => {
    // sending the last step too is what the arrival does anyway
    for (let sent = 0; sent < 8; sent += 4) await Promise.all([0, 1, 2, 3].map((more) => life(steps, sent + more, [0, 1])));
  });
});
