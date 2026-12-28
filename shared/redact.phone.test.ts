import { describe, expect, it } from "vitest";

import { redactLog, redactLogText, redactRoomMemory, redactSecrets, redactSecretsInText, StreamSecretMasker } from "./redact";

const body = "Ab_9-".repeat(8) + "XYZ";
const roomBody = "q7Zr2-Kx9_vLm4TnB8wYc1HdJ5sFgP3aQe6UoV0iRtN";
const tokens = [`wkp_${body}`, `wkd_${body}`, `wki_${roomBody}`, `wkg_${roomBody}`, `wgk_${roomBody}`];

it.each([
  `wkt_${body}`, `wkt1.${body}.sig`, `wka1.${body}.sig`, `wki1.${body}.sig`,
  `wks1:example.net:wki1.${body}.sig`, `/remote?key=${"ab".repeat(32)}`,
])("keeps a sign-in code out of logs, streams and room memory (%#)", (code) => {
  const line = `see ${code} done`;
  expect(redactSecretsInText(line)).toBe(line);
  expect(redactSecrets({ text: line })).toEqual({ text: line });
  const live = new StreamSecretMasker();
  expect([...line].map((char) => live.push(char)).join("") + live.flush()).toBe(line);
  const masked = redactLogText(line);
  expect(masked).toMatch(/^see .*«redacted \d+ chars» done$/);
  expect(redactRoomMemory(line)).toBe(masked);
  expect(redactLog({ text: line })).toEqual({ text: masked });
  const masker = new StreamSecretMasker("log");
  expect([...line].map((char) => masker.push(char)).join("") + masker.flush()).toBe(masked);
});

it.each([
  ["pairing code: ", "012345"],
  ["room code: ", "ABCD23"],
  ["room code: ", "ABCDEFGH"],
  ["invite code: ", "Z34DH234"],
])("keeps %s out of recorded copies", (label, code) => {
  const text = label + code;
  expect(redactSecretsInText(text)).toBe(text);
  const masked = redactLogText(text);
  expect(masked).not.toContain(code);
  expect(redactRoomMemory(text)).not.toContain(code);
  expect(redactLog({ text })).toEqual({ text: masked });
  const log = new StreamSecretMasker("log");
  expect([...text].map(char => log.push(char)).join("") + log.flush()).toBe(masked);
});

it.each(["ABCDEF", "ABCDEFGH", "012345"])("masks a code stored on its own (%s)", code => {
  const masked = `«redacted ${code.length} chars»`;
  expect(redactLog({ roomCode: code })).toEqual({ roomCode: masked });
  expect(redactRoomMemory(code)).toBe(masked);
  const log = new StreamSecretMasker("log");
  expect([...code].map(char => log.push(char)).join("") + log.flush()).toBe(masked);
});

it("keeps ordinary build numbers and words legible", () => {
  const text = "STATUS for build 123456";
  expect(redactLogText(text)).toBe(text);
});

describe.each(tokens)("phone token %s", (token) => {
  it("masks a bare token", () => {
    expect(redactSecretsInText(`token is ${token}.`)).toBe(`token is «redacted 47 chars».`);
  });

  it("masks a token inside a pairing URL", () => {
    expect(redactSecretsInText(`open https://pc.ts.net/pair#k=${token}`)).toBe("open https://pc.ts.net/pair#k=«redacted 47 chars»");
  });

  it.each(Array.from({ length: token.length - 1 }, (_, i) => i + 1))("holds a token split at offset %i", (split) => {
    const masker = new StreamSecretMasker();
    expect(masker.push(`see ${token.slice(0, split)}`)).toBe("see ");
    expect(masker.push(token.slice(split))).toBe("");
    expect(masker.push(" done")).toBe("«redacted 47 chars» done");
    expect(masker.flush()).toBe("");
  });
});

it("masks the secret in a team room invite code", () => {
  expect(redactSecretsInText(`code: wkr1:pc.relay.example:inv-1.wki_${roomBody}`)).toBe("code: wkr1:pc.relay.example:inv-1.«redacted 47 chars»");
});
