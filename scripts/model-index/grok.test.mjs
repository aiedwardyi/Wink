import { expect, it } from "vitest";
import { parseXai } from "./fetch-list-prices.mjs";

it("takes all six list rates from a discounted xAI row", () => {
  const rates = [2, 0.2, 6, 4, 0.4, 12];
  const cells = rates.map(rate => `List price $${rate}, beta price $${rate / 2} $${rate} $${rate / 2}`);
  const html = `<tr>Model Context Short context Long context</tr><tr>Input Cached Output Input Cached Output</tr>
    <tr>grok-5-beta Beta 50% off Long context ≥ 256k tokens 576k ${cells.join(" ")}</tr>`;
  expect(parseXai(html, ["grok-5-beta"])["grok-5-beta"]).toEqual({
    input: 2, cachedInput: 0.2, output: 6, upToTokens: 255999, above: { input: 4, cachedInput: 0.4, output: 12 },
  });
});
