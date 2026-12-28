import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";

import { createMspChannel, uuidv7 } from "./protocol.ts";

it("reads recorded notifications across byte boundaries", () => {
  const { reply } = JSON.parse(readFileSync("test/fixtures/recorded/muse/two-turns-one-host.json", "utf8"));
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  const channel = createMspChannel(child as never);
  const seen: unknown[] = [];
  const expected: unknown[] = [];
  channel.onNotification((method, params) => seen.push({ method, params }));
  for (const { dir, msg } of reply.wire) {
    if (dir !== "in" || !msg.method || msg.id !== undefined) continue;
    expected.push({ method: msg.method, params: msg.params });
    for (const byte of Buffer.from(JSON.stringify(msg) + "\n")) child.stdout.write(Buffer.of(byte));
  }
  channel.detach();
  expect(expected.length).toBeGreaterThan(0);
  expect(seen).toEqual(expected);
});

const V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("uuidv7", () => {
  it("emits 36-char version-7 ids the host accepts", () => {
    for (let i = 0; i < 50; i++) expect(uuidv7()).toMatch(V7);
    expect(new Set(Array.from({ length: 50 }, () => uuidv7())).size).toBe(50);
  });

  it("orders by time", () => {
    expect(uuidv7(1000, () => 0) < uuidv7(2000, () => 0)).toBe(true);
  });
});
