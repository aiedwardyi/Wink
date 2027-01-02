import { describe, expect, it, vi } from "vitest";

import type { Message } from "./store.ts";
import { usagePc } from "./usage-pc.ts";

const devices = [{ deviceId: "pc-a", name: "Desk PC", current: false }, { deviceId: "pc-b", name: "Laptop", current: true }];
const wait = { id: "wait", weekly: false, state: "finished", resumesAt: null, account: "Claude 2" } as const;
const row = (tool: Partial<NonNullable<Message["tool"]>>, from?: Message["from"]): Message =>
  ({ id: "m", at: 1, role: "bot", kind: "activity", ...(from && { from }), tool: { name: "error: Plan spent", ok: false, ...tool } });
const own = (botId: string) => botId === "mine";

describe("usagePc", () => {
  it("names the person's other PC a wait, account move or plain limit row is about", () => {
    expect(usagePc(row({ usageWait: { ...wait, ownerDeviceId: "pc-a" } }), "pc-b", () => devices, own)).toEqual({ name: "Desk PC" });
    expect(usagePc(row({ usageLimit: { resetsAt: null, ownerDeviceId: "pc-a" } }), "pc-b", () => devices, own)).toEqual({ name: "Desk PC" });
  });

  it("leaves this PC's rows and rows with no PC as they are, without reading the device list", () => {
    const list = vi.fn(() => devices);
    expect(usagePc(row({ usageWait: { ...wait, ownerDeviceId: "pc-b" } }), "pc-b", list, own)).toBeUndefined();
    expect(usagePc(row({ usageLimit: { resetsAt: null } }), "pc-b", list, own)).toBeUndefined();
    expect(usagePc(row({}), "pc-b", list, own)).toBeUndefined();
    expect(list).not.toHaveBeenCalled();
  });

  it("says your other PC when the person's own PC has no name here", () => {
    expect(usagePc(row({ usageWait: { ...wait, ownerDeviceId: "pc-gone" } }), "pc-b", () => devices, own)).toEqual({});
    expect(usagePc(row({ usageLimit: { resetsAt: null, ownerDeviceId: "pc-gone" } }, { botId: "mine", name: "Solo", color: "blue" }), "pc-b", () => [], own)).toEqual({});
  });

  it("never names a PC for another person's bot in a team group", () => {
    expect(usagePc(row({ usageWait: { ...wait, ownerDeviceId: "pc-guest" } }, { botId: "guest-bot", name: "Guest", color: "blue" }), "pc-b", () => devices, own)).toBeUndefined();
  });
});
