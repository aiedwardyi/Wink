import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { picturePixels } from "./picture-size.ts";

const folder = mkdtempSync(join(tmpdir(), "picture-size-"));
afterAll(() => removeTempDir(folder));

const be = (...sides: number[]) => Buffer.from(sides.flatMap((side) => [side >> 8, side & 255]));
const le = (...sides: number[]) => Buffer.from(sides.flatMap((side) => [side & 255, side >> 8]));
const text = (value: string) => Buffer.from(value, "latin1");
const part = (kind: number, body: Buffer) => Buffer.concat([Buffer.from([0xff, kind]), be(body.length + 2), body]);
const frame = (kind: number, width: number, height: number) => part(kind, Buffer.concat([Buffer.from([8]), be(height, width), Buffer.alloc(10)]));
const jpeg = (...parts: Buffer[]) => Buffer.concat([Buffer.from([0xff, 0xd8]), ...parts]);
const gif = (screen: [number, number], ...parts: Buffer[]) => Buffer.concat([text("GIF89a"), le(...screen), Buffer.from([0x80, 0, 0]), Buffer.alloc(6), ...parts]);
const image = (x: number, y: number, width: number, height: number) => Buffer.concat([Buffer.from([0x2c]), le(x, y, width, height), Buffer.from([0])]);
const webp = (kind: string, body: Buffer) => Buffer.concat([text("RIFF\0\0\0\0WEBP"), text(kind), Buffer.alloc(4), body, Buffer.alloc(8)]);

it.each([
  ["png", Buffer.concat([text("\x89PNG\r\n\x1a\n\0\0\0\rIHDR"), be(0, 20_000, 0, 20_000)]), 400_000_000],
  ["png", text("\x89PNG\r\n\x1a\n"), Infinity],
  ["jpeg", jpeg(frame(0xc0, 8_064, 6_048)), 48_771_072],
  // a small picture for lists stands in front of the big one
  ["jpeg", jpeg(part(0xe1, jpeg(frame(0xc0, 160, 120))), Buffer.from([0xff]), part(0xc4, Buffer.alloc(20)), frame(0xc2, 20_000, 20_000)), 400_000_000],
  ["jpeg", jpeg(part(0xda, Buffer.alloc(10)), frame(0xc0, 8, 8)), Infinity],
  ["jpeg", jpeg(...Array.from({ length: 5_000 }, () => part(0xe0, Buffer.alloc(0))), frame(0xc0, 8, 8)), Infinity],
  ["gif", gif([20_000, 20_000], image(0, 0, 1, 1)), 400_000_000],
  // a browser makes the screen as large as the first picture on it
  ["gif", gif([1, 1], Buffer.from([0x21, 0xf9, 4, 0, 0, 0, 0, 0]), image(5_000, 0, 15_000, 20_000)), 400_000_000],
  ["gif", gif([1, 1]), Infinity],
  ["webp", webp("VP8 ", Buffer.concat([Buffer.from([0, 0, 0, 0x9d, 1, 0x2a]), le(16_383, 16_000)])), 262_128_000],
  ["webp", webp("VP8L", Buffer.concat([Buffer.from([0x2f]), le(0xffff, 0x0fff)])), 16_384 * 16_384],
  ["webp", webp("VP8X", Buffer.concat([Buffer.alloc(4), le(19_999), Buffer.from([0]), le(19_999), Buffer.from([0])])), 400_000_000],
  ["webp", webp("JUNK", Buffer.alloc(20)), Infinity],
])("knows how many pixels a %s unpacks to", async (kind, bytes, pixels) => {
  const path = join(folder, "picture");
  writeFileSync(path, bytes);
  expect(await picturePixels(path, `image/${kind}`)).toBe(pixels);
});
