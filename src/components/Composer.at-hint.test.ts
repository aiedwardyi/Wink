import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ bots: new Array<Bot>(), dispatch: vi.fn() }));

vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  api: vi.fn(async () => ({})),
  useStore: () => ({
    state: { bots: h.bots, acceptedSends: {}, instances: [], pendingQueued: {} },
    dispatch: h.dispatch,
  }),
}));

import { type Bot, type Group } from "@/state/store";
import { Composer } from "./Composer";

let root: ReturnType<typeof createRoot> | null = null;
let host: HTMLDivElement | null = null;

const bot = (id: string, hidden = false): Bot => ({
  id, threadId: `${id}-thread`, name: id, title: "", description: "",
  notifications: false, color: "blue", unread: false, messages: [], hidden,
  modelSelection: { instanceId: "grok", model: "grok" },
});

const active = bot("Active");
const group: Group = {
  id: "room", threadId: "room-thread", name: "Room", memberIds: ["Scout"], messages: [],
  defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 0,
};

const hint = async (bots: Bot[], props: Parameters<typeof Composer>[0]) => {
  h.bots = bots;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(createElement(Composer, props)));
  return host.querySelector("textarea")!.placeholder;
};

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  root = null;
  host = null;
  window.localStorage.clear();
  vi.clearAllMocks();
});

describe("message box hint teaches @", () => {
  it("stays plain with one bot", async () => {
    expect(await hint([active], { bot: active })).toBe("Message Active");
  });

  it("stays plain when the other bots are hidden", async () => {
    expect(await hint([active, bot("Ghost", true)], { bot: active })).toBe("Message Active");
  });

  it("says how to ask another bot once there are two", async () => {
    expect(await hint([active, bot("Scout")], { bot: active })).toBe("Message Active, or type @ to ask another bot");
  });

  it("leaves a group's own hint alone", async () => {
    const two = [bot("Scout"), bot("Sage")];
    const alone = await hint([bot("Scout")], { group, members: [bot("Scout")] });
    await act(async () => root!.unmount());
    host!.remove();
    expect(await hint(two, { group, members: [bot("Scout")] })).toBe(alone);
    expect(alone).not.toContain("type @");
  });
});
