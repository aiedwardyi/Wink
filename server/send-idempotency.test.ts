import { describe, expect, it, vi } from "vitest";

import { acceptedSendMatch, keptPasted, parsePasted, parseSendId, sendFingerprint, SendSequencer } from "./send-idempotency.ts";
import type { Message } from "./store.ts";

function userMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "message-1",
    at: 1,
    role: "user",
    kind: "text",
    text: "ship it",
    sendId: "send_1234567890123456",
    ...overrides,
  };
}

describe("send idempotency", () => {
  it("takes paste marks only as spans inside the text, never refusing the send", () => {
    expect(parsePasted([[0, 5], [6, 9]], "hello you", false)).toEqual([[0, 5], [6, 9]]);
    for (const none of [undefined, [], "0,5"]) expect(parsePasted(none, "hello you", false)).toBeUndefined();
    for (const lost of [[[0, 0]], [[0, 10]], [[-1, 2]], [[0.5, 2]], [[0, 2, 3]]]) expect(parsePasted(lost, "hello you", false)).toEqual([[0, 0]]);
    expect(parsePasted(undefined, "hello you", true)).toEqual([[0, 0]]);
  });

  it("keeps paste marks over an edit, and marks the whole line where it cannot tell", () => {
    const was = { text: "Read: run it daily. Thanks", pasted: [[6, 19]] as Array<[number, number]> };
    expect(keptPasted(was, "Please read: run it daily. Thanks")).toEqual([[13, 26]]);
    expect(keptPasted(was, "Read: run it daily. Bye")).toEqual([[6, 19]]);
    expect(keptPasted(was, "Read: Thanks")).toEqual([[0, 12]]);
    expect(keptPasted({ text: "Read", pasted: [[0, 0]] }, "Read this")).toEqual([[0, 0]]);
    expect(keptPasted(was, "Read: run it hourly. Thanks")).toEqual([[0, 27]]);
    expect(keptPasted({ text: "Read" }, "Read this")).toBeUndefined();
    expect(keptPasted({ text: "Read" }, "Read this", [[5, 9]])).toEqual([[5, 9]]);
    expect(keptPasted(was, "Read: run it daily. Bye", [[6, 19]])).toEqual([[6, 19]]);
  });

  it("accepts bounded client ids and rejects malformed input", () => {
    expect(parseSendId(undefined)).toBeUndefined();
    expect(parseSendId("send_1234567890123456")).toBe("send_1234567890123456");
    expect(() => parseSendId("short")).toThrow(/client-generated id/);
    expect(() => parseSendId("spaces are not ids 1234")).toThrow(/client-generated id/);
  });

  it("returns only an exact canonical user-message receipt", () => {
    const sendId = "send_1234567890123456";
    const message = userMessage({ replyToId: "reply-1" });
    expect(acceptedSendMatch([message], sendId, "ship it", "reply-1")).toEqual({
      kind: "match",
      message,
    });
    expect(acceptedSendMatch([message], sendId, "different", "reply-1")).toEqual({
      kind: "conflict",
    });
    expect(acceptedSendMatch([message], "send_9999999999999999", "ship it", "reply-1")).toEqual({
      kind: "none",
    });
  });

  it("coalesces simultaneous retries onto one operation", async () => {
    const sequencer = new SendSequencer();
    let releaseFirst = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const order: string[] = [];
    const fingerprint = sendFingerprint("first", undefined);
    const first = sequencer.run("same", fingerprint, async () => {
      order.push("first:start");
      await gate;
      order.push("first:end");
      return 1;
    });
    const secondWork = vi.fn(async () => {
      order.push("second");
      return 2;
    });
    const second = sequencer.run("same", fingerprint, secondWork);
    await Promise.resolve();
    expect(secondWork).not.toHaveBeenCalled();
    releaseFirst();
    await expect(Promise.all([first, second])).resolves.toEqual([1, 1]);
    expect(order).toEqual(["first:start", "first:end"]);
    expect(secondWork).not.toHaveBeenCalled();

    await expect(sequencer.run("same", fingerprint, secondWork)).resolves.toBe(2);
    expect(secondWork).toHaveBeenCalledOnce();
  });

  it("rejects a concurrent payload change and shares the first rejection", async () => {
    const sequencer = new SendSequencer();
    let rejectFirst = (_error: Error) => {};
    const gate = new Promise<number>((_resolve, reject) => {
      rejectFirst = reject;
    });
    const firstWork = vi.fn(() => gate);
    const secondWork = vi.fn(async () => 2);
    const first = sequencer.run("same-error", "one", firstWork);
    const same = sequencer.run("same-error", "one", secondWork);
    await expect(sequencer.run("same-error", "different", secondWork)).rejects.toMatchObject({
      status: 409,
    });
    rejectFirst(new Error("transport lost"));
    await expect(first).rejects.toThrow("transport lost");
    await expect(same).rejects.toThrow("transport lost");
    expect(firstWork).toHaveBeenCalledOnce();
    expect(secondWork).not.toHaveBeenCalled();

    await expect(sequencer.run("same-error", "one", secondWork)).resolves.toBe(2);
  });
});
