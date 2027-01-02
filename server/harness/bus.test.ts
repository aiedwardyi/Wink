// The bus is the seam every client depends on: events must arrive
// stamped with their instanceId, cross-driver leaks must be dropped, and
// neither logging nor a broken listener may take down the stream.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { autoVerdict } from "../auto-approve.ts";
import { EVENTS_DIR, ensureDirs } from "../config.ts";
import type { RuntimeEvent } from "../contracts.ts";
import { redactSecrets } from "../redact.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { EventBus } from "./bus.ts";
import { removeTestData } from "../testing/test-home.ts";

const testEvent = (over: Partial<RuntimeEvent> = {}): RuntimeEvent =>
  ({
    eventId: "ev-1",
    provider: "fake",
    threadId: "thread-1",
    createdAt: new Date().toISOString(),
    type: "turn.started",
    ...over,
  }) as RuntimeEvent;

async function liveInstance() {
  const fake = makeFakeDriver();
  await fake.driver.create({
    instanceId: "inst-1",
    displayName: undefined,
    environment: {},
    enabled: true,
    config: {},
  });
  return fake.created.get("inst-1")!;
}

describe("EventBus", () => {
  beforeEach(() => {
    removeTestData(EVENTS_DIR);
    ensureDirs();
  });

  it("stamps events from an attached adapter with the instanceId", async () => {
    const { instance, emit } = await liveInstance();
    const bus = new EventBus();
    bus.attach([instance]);
    const seen: RuntimeEvent[] = [];
    bus.subscribe((e) => seen.push(e));

    emit(testEvent());
    expect(seen).toHaveLength(1);
    expect(seen[0].providerInstanceId).toBe("inst-1");
  });

  it("drops events claiming a different driver kind (cross-driver invariant)", async () => {
    const { instance, emit } = await liveInstance();
    const bus = new EventBus();
    bus.attach([instance]);
    const seen: RuntimeEvent[] = [];
    bus.subscribe((e) => seen.push(e));

    emit(testEvent({ provider: "impostor" }));
    expect(seen).toHaveLength(0);
  });

  it.each([["", "ghp_Qm7Zt4Lw9Xc2Vb6Nk8", ["Pd3Rf5", "Hj1Ty0Gs4Ua7 is"]], ["after a retry", "ghp_Qm7Zt4Lw9Xc2Vb6Nk8", ["Pd3Rf5Hj1Ty0Gs4Ua7", " is"]], ["with no deltas", "ghp_Qm7Zt4Lw9Xc2Vb6Nk8", []], ["in a key long enough alone", "ghp_Qm7Zt4Lw9Xc2Vb6Nk8Wq", ["Pd3Rf5Hj1Ty0Gs4Ua7 is"]]] as const)("hides the rest of a key when an answer starts over inside it %s", async (how, first, pieces) => {
    const { instance, emit } = await liveInstance();
    const bus = new EventBus();
    bus.attach([instance]);
    const seen: RuntimeEvent[] = [];
    bus.subscribe((e) => seen.push(e));
    const threadId = "restarted-key-" + how.replaceAll(" ", "-");
    const say = (itemId: string, delta: string) => emit(testEvent({ threadId, type: "content.delta", streamKind: "assistant_text", itemId, delta }));
    say("one", "The key is " + first);
    if (how === "after a retry") emit(testEvent({ threadId, type: "turn.retrying", attempt: 1, delayMs: 0, reason: "fixture" }));
    for (const piece of pieces) say("two", piece);
    emit(testEvent({ threadId, type: "item.completed", itemType: "assistant_text", itemId: "two", text: "Pd3Rf5Hj1Ty0Gs4Ua7 is what I found." }));
    emit(testEvent({ threadId, type: "turn.completed", ok: true }));
    expect(seen.flatMap((e) => (e.type === "content.delta" && e.itemId === "two" ? [e.delta] : [])).join("")).toBe(pieces.length ? "«redacted 18 chars» is" : "");
    expect(seen.find((e) => e.type === "item.completed")).toMatchObject({ text: "«redacted 18 chars» is what I found." });
    expect(readFileSync(join(EVENTS_DIR, threadId + ".ndjson"), "utf8")).not.toMatch(/Qm7Zt4|Vb6Nk8|Pd3Rf5|Gs4Ua7/);
  });

  it.each([["The key is Apple and ", "Pear is"], ["The key is ghp_Qm7Zt4", "The key is"], ["My token: ", "Something else"]])("leaves an answer that starts over after %j as it is", async (first, next) => {
    const { instance, emit } = await liveInstance();
    const bus = new EventBus();
    bus.attach([instance]);
    const seen: string[] = [];
    bus.subscribe((e) => { if (e.type === "content.delta" && e.itemId === "two") seen.push(e.delta); if (e.type === "item.completed" && e.itemType === "assistant_text") seen.push(e.text); });
    for (const [itemId, delta] of [["one", first], ["two", next]]) emit(testEvent({ type: "content.delta", streamKind: "assistant_text", itemId, delta }));
    emit(testEvent({ type: "item.completed", itemType: "assistant_text", itemId: "two", text: next }));
    expect(seen.join("|")).toBe(next + "|" + next);
  });

  it("tees every published event to the per-thread NDJSON log", () => {
    const bus = new EventBus();
    bus.publish(testEvent({ threadId: "log-me" }));

    const logged = readFileSync(join(EVENTS_DIR, "log-me.ndjson"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(logged).toHaveLength(1);
    expect(logged[0].type).toBe("turn.started");
  });

  it("redacts credential-shaped content before writing the NDJSON log", () => {
    const key = `sk-ant-api03-${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    const bus = new EventBus();
    bus.publish(testEvent({
      threadId: "redacted-log",
      type: "runtime.error",
      message: `provider returned ${key}`,
    }));

    const logged = readFileSync(join(EVENTS_DIR, "redacted-log.ndjson"), "utf8");
    expect(logged).not.toContain(key);
    expect(logged).toContain("«redacted");
  });

  it("auto-mode allows a request.opened summary that only mentions shutdown in a branch name", () => {
    const summary =
      "cd /c/Users/you/Desktop/demo-app && git push -u origin feat/graceful-shutdown && git log --oneline -1";
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(event));
    bus.publish(testEvent({
      threadId: "branch-shutdown",
      type: "request.opened",
      requestType: "permission",
      requestId: "ask-branch",
      tool: "Bash",
      summary,
    }));
    const opened = seen[0] as RuntimeEvent & { type: "request.opened" };
    expect(autoVerdict({ autoApprove: true }, opened.tool, opened.summary)).toMatchObject({
      approve: "auto-approved Bash",
      source: "auto-mode",
    });
  });

  it("lets policy see the raw sensitive path that persist and client copies mask", () => {
    // token=… is credential-shaped, so redactSecrets hides ~/.aws/credentials
    // before sensitive-guard can match it. Ask mode must inspect the original.
    const summary = `token=~/.aws/credentials; cat "$token"`;
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(event));
    bus.publish(testEvent({
      threadId: "policy-raw",
      type: "request.opened",
      requestType: "permission",
      requestId: "ask-1",
      tool: "Bash",
      summary,
    }));

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ type: "request.opened", tool: "Bash", summary });
    const opened = seen[0] as RuntimeEvent & { type: "request.opened" };
    const verdict = autoVerdict({}, opened.tool, opened.summary);
    expect(verdict.source).toBe("sensitive-guard");
    expect(verdict.approve).toBeNull();

    const logged = readFileSync(join(EVENTS_DIR, "policy-raw.ndjson"), "utf8");
    expect(logged).not.toContain("~/.aws/credentials");
    expect(logged).toContain("«redacted");

    // Same transform broadcast() applies to SSE frames (PR72). Do not undo that.
    const client = redactSecrets({ kind: "runtime", event: seen[0] });
    expect(JSON.stringify(client)).not.toContain("~/.aws/credentials");
    expect(JSON.stringify(client)).toContain("«redacted");
    const clientEvent = (client as { event: { tool: string; summary: string } }).event;
    expect(autoVerdict({}, clientEvent.tool, clientEvent.summary).source).toBe("no-grant");
    expect(autoVerdict({ autoApprove: true }, opened.tool, opened.summary).approve).toBe("auto-approved Bash");
  });

  it("keeps PR72 client redaction: persist and SSE-shaped copies hide secrets", () => {
    const key = `sk-ant-api03-${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(event));
    bus.publish(testEvent({
      threadId: "redacted-live",
      type: "runtime.error",
      message: `provider returned ${key}`,
    }));

    expect(seen).toHaveLength(1);
    // Policy/subscribers see the original; only persist + client copies mask.
    expect(JSON.stringify(seen[0])).toContain(key);
    const logged = readFileSync(join(EVENTS_DIR, "redacted-live.ndjson"), "utf8");
    expect(logged).not.toContain(key);
    expect(logged).toContain("«redacted");
    const client = redactSecrets({ kind: "runtime", event: seen[0] });
    expect(JSON.stringify(client)).not.toContain(key);
    expect(JSON.stringify(client)).toContain("«redacted");
  });

  it("persists ordinary short assistant text before turn completion", () => {
    const sentence = "This chat is a latency probe measuring how fast Maple replies.";
    const bus = new EventBus();
    for (let i = 0; i < sentence.length; i += 5) {
      bus.publish(testEvent({
        threadId: "short-reply",
        type: "content.delta",
        streamKind: "assistant_text",
        delta: sentence.slice(i, i + 5),
      }));
    }
    const beforeComplete = readFileSync(join(EVENTS_DIR, "short-reply.ndjson"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((e) => e.type === "content.delta")
      .map((e) => e.delta)
      .join("");
    expect(beforeComplete.length).toBeGreaterThan(20);
    bus.publish(testEvent({ threadId: "short-reply", type: "turn.completed", ok: true }));
    const joined = readFileSync(join(EVENTS_DIR, "short-reply.ndjson"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((e) => e.type === "content.delta")
      .map((e) => e.delta)
      .join("");
    expect(joined).toBe(sentence);
  });

  it("holds each stream kind's tail separately and flushes it under its own kind", () => {
    const key = `sk-ant-api03-${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    const delta = (streamKind: "assistant_text" | "reasoning_text", text: string) =>
      testEvent({ threadId: "two-streams", type: "content.delta", streamKind, delta: text });
    const bus = new EventBus();
    bus.publish(delta("reasoning_text", `thinking about ${key.slice(0, 8)}`));
    bus.publish(delta("assistant_text", "here is the answer"));
    // Leave the key open through the last delta so turn.completed must emit a reasoning flush.
    bus.publish(delta("reasoning_text", key.slice(8)));
    bus.publish(testEvent({ threadId: "two-streams", type: "turn.completed" }));

    const logged = readFileSync(join(EVENTS_DIR, "two-streams.ndjson"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const joined = (kind: string) =>
      logged.filter((e) => e.streamKind === kind).map((e) => e.delta).join("");

    expect(joined("assistant_text")).toBe("here is the answer");
    expect(joined("reasoning_text")).not.toContain(key);
    expect(joined("reasoning_text")).toMatch(/^thinking about «redacted \d+ chars»$/);
    expect(logged.some((e) => e.eventId === "ev-1-delta-flush-reasoning_text")).toBe(true);
    expect(logged.filter((e) => String(e.eventId).includes("delta-flush-assistant_text"))).toHaveLength(0);
  });

  it("flushes a text block's held tail before its item.completed", () => {
    const bus = new EventBus();
    const delta = (eventId: string, text: string) =>
      testEvent({ eventId, threadId: "ghost-tail", type: "content.delta", streamKind: "assistant_text", delta: text });
    bus.publish(delta("ev-1", "the bot writes this."));
    bus.publish(delta("ev-2", '"'));
    bus.publish(testEvent({
      eventId: "ev-item",
      threadId: "ghost-tail",
      type: "item.completed",
      itemType: "assistant_text",
      text: 'the bot writes this."',
    }));
    bus.publish(testEvent({ eventId: "ev-done", threadId: "ghost-tail", type: "turn.completed", ok: true }));

    const logged = readFileSync(join(EVENTS_DIR, "ghost-tail.ndjson"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const ids = logged.map((e) => e.eventId);
    expect(ids).toContain("ev-item-delta-flush-assistant_text");
    expect(ids.indexOf("ev-item-delta-flush-assistant_text")).toBeLessThan(ids.indexOf("ev-item"));
    expect(logged.filter((e) => e.type === "content.delta").map((e) => e.delta).join("")).toBe('the bot writes this."');
  });

  it("still masks a secret split across deltas when its block ends", () => {
    const key = `sk-ant-api03-${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    const bus = new EventBus();
    bus.publish(testEvent({ eventId: "ev-1", threadId: "split-secret", type: "content.delta", streamKind: "assistant_text", delta: key.slice(0, 10) }));
    bus.publish(testEvent({ eventId: "ev-2", threadId: "split-secret", type: "content.delta", streamKind: "assistant_text", delta: key.slice(10) }));
    bus.publish(testEvent({ eventId: "ev-item", threadId: "split-secret", type: "item.completed", itemType: "assistant_text", text: `leaked ${key}` }));
    bus.publish(testEvent({ eventId: "ev-done", threadId: "split-secret", type: "turn.completed", ok: true }));

    const logged = readFileSync(join(EVENTS_DIR, "split-secret.ndjson"), "utf8");
    expect(logged).not.toContain(key);
    expect(logged).not.toContain(key.slice(0, 20));
    expect(logged).toContain("«redacted");
    const ids = logged.trim().split("\n").map((l) => JSON.parse(l).eventId);
    expect(ids).toContain("ev-item-delta-flush-assistant_text");
    expect(ids.indexOf("ev-item-delta-flush-assistant_text")).toBeLessThan(ids.indexOf("ev-item"));
  });

  it("keeps the reasoning stream held while a text block ends", () => {
    const key = `sk-ant-api03-${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    const bus = new EventBus();
    bus.publish(testEvent({ threadId: "reasoning-held", type: "content.delta", streamKind: "reasoning_text", delta: `mulling over ${key.slice(0, 10)}` }));
    bus.publish(testEvent({ threadId: "reasoning-held", type: "content.delta", streamKind: "assistant_text", delta: "the bot writes this." }));
    bus.publish(testEvent({ eventId: "ev-item", threadId: "reasoning-held", type: "item.completed", itemType: "assistant_text", text: "the bot writes this." }));
    bus.publish(testEvent({ threadId: "reasoning-held", type: "content.delta", streamKind: "reasoning_text", delta: `${key.slice(10)} done` }));
    bus.publish(testEvent({ eventId: "ev-done", threadId: "reasoning-held", type: "turn.completed", ok: true }));

    const logged = readFileSync(join(EVENTS_DIR, "reasoning-held.ndjson"), "utf8");
    expect(logged).not.toContain(key);
    const entries = logged.trim().split("\n").map((l) => JSON.parse(l));
    expect(entries.map((e) => e.eventId)).not.toContain("ev-item-delta-flush-reasoning_text");
    expect(entries.filter((e) => e.streamKind === "reasoning_text").map((e) => e.delta).join(""))
      .toMatch(/mulling over «redacted \d+ chars» done/);
  });

  it("does not flush held text for a non-text item.completed", () => {
    const bus = new EventBus();
    bus.publish(testEvent({ threadId: "tool-no-flush", type: "content.delta", streamKind: "assistant_text", delta: '"' }));
    bus.publish(testEvent({ eventId: "ev-tool", threadId: "tool-no-flush", type: "item.completed", itemType: "tool", ok: true }));
    bus.publish(testEvent({ eventId: "ev-done", threadId: "tool-no-flush", type: "turn.completed", ok: true }));

    const ids = readFileSync(join(EVENTS_DIR, "tool-no-flush.ndjson"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l).eventId);
    expect(ids).not.toContain("ev-tool-delta-flush-assistant_text");
    expect(ids).toContain("ev-done-delta-flush-assistant_text");
  });

  it("keeps a streamed PEM private key out of the canonical log", () => {
    const line = "AbCd0123+/".repeat(10);
    const pem = `-----BEGIN PRIVATE KEY-----\n${Array(8).fill(line).join("\n")}\n-----END PRIVATE KEY-----`;
    const bus = new EventBus();
    for (let i = 0; i < pem.length; i += 40) {
      bus.publish(
        testEvent({ threadId: "pem-stream", type: "content.delta", streamKind: "assistant_text", delta: pem.slice(i, i + 40) }),
      );
    }
    bus.publish(testEvent({ threadId: "pem-stream", type: "turn.completed" }));

    const logged = readFileSync(join(EVENTS_DIR, "pem-stream.ndjson"), "utf8");
    expect(logged).not.toContain(line);
    const joined = logged
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((e) => e.type === "content.delta")
      .map((e) => e.delta)
      .join("");
    expect(joined).toMatch(/^-----BEGIN PRIVATE KEY-----\n«redacted \d+ chars»\n-----END PRIVATE KEY-----$/);
  });

  it("keeps an open PEM block across a mid-stream event", () => {
    const line = "AbCd0123+/".repeat(10);
    const body = Array(8).fill(line).join("\n");
    const bus = new EventBus();
    const delta = (text: string) =>
      testEvent({ threadId: "pem-split", type: "content.delta", streamKind: "assistant_text", delta: text });
    bus.publish(delta(`-----BEGIN PRIVATE KEY-----\n${body.slice(0, 400)}`));
    // Claude emits this mid-stream; it must not tear the masker down.
    bus.publish(testEvent({ threadId: "pem-split", type: "item.updated", itemType: "reasoning", tokens: 12 }));
    bus.publish(delta(`${body.slice(400)}\n-----END PRIVATE KEY-----`));
    bus.publish(testEvent({ threadId: "pem-split", type: "turn.completed", ok: true }));

    const logged = readFileSync(join(EVENTS_DIR, "pem-split.ndjson"), "utf8");
    expect(logged).not.toContain(line);
    expect(logged).toContain("«redacted");
  });

  it("masks an unterminated PEM block in a completed full-text event", () => {
    const line = "AbCd0123+/".repeat(10);
    const bus = new EventBus();
    bus.publish(
      testEvent({
        threadId: "pem-text",
        type: "item.completed",
        itemType: "assistant_text",
        text: `-----BEGIN PRIVATE KEY-----\n${Array(8).fill(line).join("\n")}`,
      }),
    );
    expect(readFileSync(join(EVENTS_DIR, "pem-text.ndjson"), "utf8")).not.toContain(line);
  });

  it("hands a subscriber the original delta while every persisted copy is masked", () => {
    const line = "AbCd0123+/".repeat(10);
    const pem = `-----BEGIN PRIVATE KEY-----\n${Array(8).fill(line).join("\n")}\n-----END PRIVATE KEY-----`;
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe((e) => seen.push(e));
    for (const chunk of pem.match(/[\s\S]{1,40}/g) ?? []) {
      bus.publish(testEvent({ threadId: "pem-live", type: "content.delta", streamKind: "assistant_text", delta: chunk }));
    }
    bus.publish(testEvent({ threadId: "pem-live", type: "turn.completed", ok: true }));

    // PR72: policy sees the real text, so the raw body reaches a subscriber by
    // design. The client-facing copy is masked at the SSE sink, not here.
    expect(seen.filter((e) => e.type === "content.delta").map((e) => e.delta).join("")).toBe(pem);
    expect(readFileSync(join(EVENTS_DIR, "pem-live.ndjson"), "utf8")).not.toContain(line);
  });

  it("reports an incomplete log once while continuing live delivery", () => {
    removeTestData(EVENTS_DIR);
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe((e) => seen.push(e));

    bus.publish(testEvent());
    bus.publish(testEvent({ eventId: "ev-2", type: "turn.completed", ok: true }));

    expect(seen).toHaveLength(3);
    expect(seen[0]).toMatchObject({
      type: "runtime.error",
      threadId: "thread-1",
      message: expect.stringContaining("event history is incomplete"),
    });
    expect(seen.slice(1).map((event) => event.eventId)).toEqual(["ev-1", "ev-2"]);
    expect(existsSync(EVENTS_DIR)).toBe(false);
  });

  it("writes the incomplete marker before the first event after logging recovers", () => {
    let failing = true;
    const writes: string[] = [];
    const append: typeof appendFileSync = vi.fn((...args: Parameters<typeof appendFileSync>) => {
      if (failing) throw new Error("disk full");
      writes.push(String(args[1]));
    });
    const bus = new EventBus(append);
    const seen: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(event));

    bus.publish(testEvent());
    failing = false;
    bus.publish(testEvent({ eventId: "ev-2", type: "turn.completed", ok: true }));
    bus.publish(testEvent({ eventId: "ev-3" }));

    const recovered = writes[0].trim().split("\n").map((line) => JSON.parse(line));
    expect(recovered.map((event) => event.type)).toEqual(["runtime.error", "turn.completed"]);
    expect(recovered[0].message).toContain("event history is incomplete");
    expect(writes[1].trim()).toContain('"eventId":"ev-3"');
    expect(seen.filter((event) => event.type === "runtime.error")).toHaveLength(1);
  });

  it("a throwing listener does not starve the others", () => {
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe(() => {
      throw new Error("bad listener");
    });
    bus.subscribe((e) => seen.push(e));

    bus.publish(testEvent());
    expect(seen).toHaveLength(1);
  });

  it("unsubscribe and detachAll stop delivery", async () => {
    const { instance, emit } = await liveInstance();
    const bus = new EventBus();
    bus.attach([instance]);
    const seen: RuntimeEvent[] = [];
    const unsub = bus.subscribe((e) => seen.push(e));

    emit(testEvent());
    unsub();
    emit(testEvent());
    expect(seen).toHaveLength(1);

    const seenAfterDetach: RuntimeEvent[] = [];
    bus.subscribe((e) => seenAfterDetach.push(e));
    bus.detachAll();
    emit(testEvent());
    expect(seenAfterDetach).toHaveLength(0);
  });
});
