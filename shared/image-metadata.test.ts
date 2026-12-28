import { crc32, deflateSync } from "node:zlib";
import { expect, it } from "vitest";

import { safeImageMetadata } from "./image-metadata.ts";
import { redactSecretsInText } from "./redact.ts";

const secret = Buffer.from("password=MetadataSecret123");
const signature = Buffer.from("89504e470d0a1a0a", "hex");

function png(type: string, data: Buffer) {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  const content = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(content));
  return Buffer.concat([size, content, crc]);
}

function block(type: string, data: Buffer) {
  const size = Buffer.alloc(4);
  size.writeUInt32LE(data.length);
  return Buffer.concat([Buffer.from(type), size, data, Buffer.alloc(data.length % 2)]);
}

function webp(...chunks: Buffer[]) {
  const bytes = Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBP"), ...chunks]);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  return bytes;
}

const end = png("IEND", Buffer.alloc(0));
const gif = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(7)]);
const profile = (data: Buffer) => png("iCCP", Buffer.concat([Buffer.from("profile\0\0"), deflateSync(data)]));

it.each([
  ["png", Buffer.concat([signature, png("abCD", secret), end])],
  ["png", Buffer.concat([signature, profile(secret), end])],
  ["webp", webp(block("META", secret))],
  ["webp", webp(block("ANMF", Buffer.concat([Buffer.alloc(16), block("META", secret)])))],
  ["gif", Buffer.concat([gif, Buffer.from([0x21, 0xf0, secret.length]), secret, Buffer.from([0, 0x3b])])],
  ["gif", Buffer.concat([gif, Buffer.from([0x3b]), secret])],
  ["jpeg", Buffer.concat([Buffer.from("ffd8ffd9", "hex"), secret])],
] as const)("checks private and trailing %s metadata", (type, bytes) => {
  expect(safeImageMetadata(bytes, `image/${type}`, redactSecretsInText)).toBe(false);
});

it.each([
  ["png", Buffer.concat([signature, png("tEXt", Buffer.from("note\0hello"))])],
  ["png", Buffer.concat([signature, end.subarray(0, -1)])],
  ["webp", webp(block("VP8 ", Buffer.alloc(1))).subarray(0, -1)],
  ["webp", webp(block("VP8 ", Buffer.alloc(4)), Buffer.alloc(3))],
  ["webp", webp(block("VP8 ", Buffer.alloc(4)), block("EXIF", Buffer.alloc(4))).subarray(0, -12)],
  ["gif", Buffer.concat([gif, Buffer.from([0x21, 0xfe, 1, 33, 0])])],
  ["gif", Buffer.concat([gif, Buffer.from([0x21, 0xfe, 1, 33])])],
] as const)("refuses a cut-off %s", (type, bytes) => {
  expect(safeImageMetadata(bytes, `image/${type}`, redactSecretsInText)).toBe(false);
});

it.each([
  ["large", profile(Buffer.alloc(1_700_000, 7))],
  ["damaged", png("iCCP", Buffer.concat([Buffer.from("profile\0\0"), deflateSync(Buffer.from("sRGB")).subarray(0, 6)]))],
])("reads the parts behind a %s colour profile", (_name, part) => {
  const packed = png("zTXt", Buffer.concat([Buffer.from("note\0\0"), deflateSync(secret)]));
  const image = (...parts: Buffer[]) => safeImageMetadata(Buffer.concat([signature, part, ...parts, end]), "image/png", redactSecretsInText);
  expect([image(), image(packed)]).toEqual([true, false]);
});

it("keeps ordinary private metadata and leaves compressed picture data alone", () => {
  const privateParts = [png("iDOT", Buffer.alloc(28)), png("npTc", Buffer.alloc(32)), profile(Buffer.from("sRGB"))];
  const image = Buffer.concat([signature, ...privateParts, png("IDAT", secret), png("fdAT", secret), end]);
  expect(safeImageMetadata(image, "image/png", redactSecretsInText)).toBe(true);
  const frame = block("ANMF", Buffer.concat([Buffer.alloc(16), block("VP8L", secret)]));
  expect(safeImageMetadata(webp(frame), "image/webp", redactSecretsInText)).toBe(true);
  expect(safeImageMetadata(Buffer.concat([gif, Buffer.from([0x3b])]), "image/gif", redactSecretsInText)).toBe(true);
});
