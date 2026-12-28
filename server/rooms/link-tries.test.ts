import { expect, it } from "vitest";

import { LinkTries } from "./link-tries.ts";

const HOUR = 3_600_000;

function setup() {
  let now = 1_000_000;
  const tries = new LinkTries(() => now);
  const guess = (address: string, link = "cafe") => {
    if (!tries.may(link, address)) return false;
    tries.wrong(link, address);
    return true;
  };
  return { tries, guess, pass: (ms: number) => void (now += ms) };
}

it("gives an address five wrong codes an hour on one link, and leaves every other address and link alone", () => {
  const { tries, guess, pass } = setup();
  expect(Array.from({ length: 7 }, () => guess("203.0.113.7"))).toEqual([true, true, true, true, true, false, false]);
  expect(tries.may("cafe", "203.0.113.8")).toBe(true);
  expect(tries.may("menu", "203.0.113.7")).toBe(true);
  pass(HOUR + 1);
  expect(tries.may("cafe", "203.0.113.7")).toBe(true);
});

it("counts a whole IPv6 /48 as one address", () => {
  const { tries, guess } = setup();
  for (let i = 0; i < 5; i++) guess(`2001:db8:1:${i}::/64`);
  expect(tries.may("cafe", "2001:db8:1:99::/64")).toBe(false);
  expect(tries.may("cafe", "2001:db8:2:1::/64")).toBe(true);
});

it("shuts nobody else out, however many addresses guess at one link", () => {
  const { tries, guess } = setup();
  for (let i = 0; i < 25_000; i++) guess(`10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`);
  expect(tries.may("cafe", "203.0.113.8")).toBe(true);
  expect(Array.from({ length: 6 }, () => guess("203.0.113.8"))).toEqual([true, true, true, true, true, false]);
});

it("needs more than a year for every code with 20,000 addresses", () => {
  const { guess } = setup();
  const anHour = Array.from({ length: 10 }, () => guess("203.0.113.7")).filter(Boolean).length;
  expect(32 ** 6 / (anHour * 20_000) / 24).toBeGreaterThan(365);
});
