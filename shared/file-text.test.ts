import { expect, it } from "vitest";

import { fileText } from "./file-text.ts";

const words = "이름,금액\r\n김민아,3";
const utf16 = Buffer.from("\ufeff" + words, "utf16le");
const cp949 = Buffer.from([0xc0, 0xcc, 0xb8, 0xa7, 0x2c, 0xb1, 0xdd, 0xbe, 0xd7, 0x0d, 0x0a, 0xb1, 0xe8, 0xb9, 0xce, 0xbe, 0xc6, 0x2c, 0x33]);

it.each([["UTF-8", Buffer.from(words)], ["UTF-8 with a mark", Buffer.from("\ufeff" + words)], ["Korean Excel", cp949], ["UTF-16", utf16], ["big-endian UTF-16", Buffer.from(utf16).swap16()]])("reads %s text with the right letters", (_name, bytes) => {
  expect(fileText(bytes)).toBe(words);
});

it("still shows text that fits no encoding", () => {
  expect(fileText(Buffer.from([0x68, 0x69, 0xff]))).toBe("hi\ufffd");
});
