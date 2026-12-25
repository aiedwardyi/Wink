// What one streamed piece costs the server, counted instead of timed: log files opened and secret patterns run.
import type * as Fs from "node:fs";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs, EVENTS_DIR, NATIVE_DIR } from "../config.ts";
import type { RuntimeEvent } from "../contracts.ts";
import { appendNative, finishNative } from "../drivers/native.ts";
import { removeRotatingLog } from "../rotating-log.ts";
import { EventBus } from "./bus.ts";

const cost = vi.hoisted(() => ({ opened: 0, closed: 0 }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- counts the real opens and closes; nothing is replaced.
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof Fs>();
  const counted = {
    ...actual,
    appendFileSync: (...args: Parameters<typeof actual.appendFileSync>) => {
      // an append by path opens and closes the file itself
      if (!Number.isInteger(args[0])) { cost.opened++; cost.closed++; }
      return actual.appendFileSync(...args);
    },
    openSync: (...args: Parameters<typeof actual.openSync>) => { cost.opened++; return actual.openSync(...args); },
    closeSync: (fd: number) => { cost.closed++; return actual.closeSync(fd); },
  };
  return { ...counted, default: counted };
});

// SAFETY: these are the fields every content.delta event has.
const piece = (threadId: string, delta: string, at = 0): RuntimeEvent => ({
  eventId: `ev-${at}`, provider: "fake", threadId, createdAt: "2026-01-01T00:00:00.000Z", turnId: "turn-1",
  type: "content.delta", streamKind: "assistant_text", delta,
}) as RuntimeEvent;
// SAFETY: a turn.completed event needs only `ok` on top of the shared fields.
const ended = (threadId: string) => ({ ...piece(threadId, ""), type: "turn.completed", ok: true }) as RuntimeEvent;
const native = (threadId: string, text: string) => appendNative(threadId, { dir: "in", source: "fake", msg: { text } });
const finish = (bus: EventBus, threadId: string) => {
  finishNative({ threadId, type: "turn.completed" });
  bus.publish(ended(threadId));
};
const logs = (threadId: string) => [EVENTS_DIR, NATIVE_DIR].map((dir) => join(dir, `${threadId}.ndjson`));

describe("a streamed reply", () => {
  beforeAll(ensureDirs);
  beforeEach(() => { cost.opened = cost.closed = 0; });

  it("opens each log once for 600 pieces, and every piece is on disk as soon as it is published", () => {
    const bus = new EventBus();
    for (let i = 0; i < 600; i++) {
      native("cost-opens", `native${i} `);
      bus.publish(piece("cost-opens", `piece${i} `, i));
      // what a crash right here would leave behind; the masker always keeps the last word back
      if (i % 100 === 99) for (const [log, name] of logs("cost-opens").map((log, at) => [log, ["piece", "native"][at]])) {
        expect(readFileSync(log!, "utf8")).toContain(`${name}${i} `);
      }
    }
    // the first native line comes before the first piece holds its log
    expect(cost.opened).toBe(3);
    finish(bus, "cost-opens");
    expect(cost.closed).toBe(cost.opened);
  });

  it("runs no key pattern over pieces that hold nothing like a key", () => {
    const bus = new EventBus();
    const matchAll = vi.spyOn(String.prototype, "matchAll");
    try {
      for (let i = 0; i < 50; i++) {
        native("cost-checks", "plain words here ");
        bus.publish(piece("cost-checks", "plain words here ", i));
      }
      expect(matchAll.mock.calls.length).toBe(0);
    } finally {
      matchAll.mockRestore();
    }
    finish(bus, "cost-checks");
  });

  it("keeps a key split over two pieces out of both open logs at every step", () => {
    const key = `sk-ant-api03-${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    for (let cut = 1; cut < key.length; cut++) {
      const bus = new EventBus();
      const id = `cost-split-${cut}`;
      for (const text of ["the key is ", key.slice(0, cut), key.slice(cut), " and more"]) {
        native(id, text);
        bus.publish(piece(id, text));
        for (const log of logs(id)) expect(readFileSync(log, "utf8")).not.toContain("sk-");
      }
      finish(bus, id);
      for (const log of logs(id)) {
        expect(readFileSync(log, "utf8")).toContain("«redacted");
        expect(readFileSync(log, "utf8")).not.toContain("sk-");
      }
    }
  });

  it("starts a fresh log when the open one is deleted, and lets a deleted chat's logs go", () => {
    const bus = new EventBus();
    const [events] = logs("cost-deleted");
    bus.publish(piece("cost-deleted", "first words "));
    unlinkSync(events!);
    bus.publish(piece("cost-deleted", "later words "));
    expect(readFileSync(events!, "utf8")).toContain("later words");
    removeRotatingLog(events!);
    expect(existsSync(events!)).toBe(false);
    expect(cost.closed).toBe(cost.opened);
  });
});
