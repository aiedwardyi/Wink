import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ bots: [] as Bot[], dispatch: vi.fn() }));

vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  api: vi.fn(async () => ({})),
  useStoreSelect: (select: (state: unknown) => unknown) => select({ bots: h.bots }),
  useStore: () => ({
    state: { bots: h.bots, acceptedSends: {}, instances: [
      { instanceId: "sprig", driverKind: "boxAgent", models: { options: [{ id: "bud", label: "Bud" }] } },
    ], pendingQueued: {} },
    dispatch: h.dispatch,
  }),
}));

import { type Bot, type Group } from "@/state/store";
import { BotAvatar } from "./Avatar";
import { Composer } from "./Composer";

let root: ReturnType<typeof createRoot> | null = null;
let host: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  root = null;
  host = null;
  window.localStorage.clear();
  vi.clearAllMocks();
});

const bot = (id: string, picture: Partial<Bot> = {}): Bot => ({
  id, threadId: `${id}-thread`, name: id, title: "", description: "",
  notifications: false, color: "blue", unread: false, messages: [],
  modelSelection: { instanceId: "grok", model: "grok" }, ...picture,
});

it("shows the same @ rows on the host and a joined PC, including teammates and older bots", async () => {
  const member = bot("Thim", { modelSelection: { instanceId: "sprig", model: "bud" } });
  h.bots = [member];
  const people = [{ id: "p1", name: "Lumo" }, { id: "p2", name: "Feni" }];
  const teamBots = [
    { id: "t1", name: "Pip", owner: "p1", color: "blue", model: { kind: "boxAgent", label: "Petal" } },
    { id: "t2", name: "Wisp", owner: "p2", color: "blue" },
  ];
  const group: Group = {
    id: "grove", threadId: "grove-thread", name: "Grove", memberIds: [member.id], messages: [],
    defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 0,
    hosted: { roomId: "r1" }, room: { name: "Grove", people, joins: [], teamBots },
  };
  const bots = [{ id: member.id, name: member.name, model: { kind: "boxAgent", label: "Bud" } }, ...teamBots];
  const room = { name: group.name, base: "/api/joined/rooms/r1", draftId: "joined:r1", people, bots };
  const away = { ids: new Set(["t1"]), waits: [] };
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(createElement("div", null,
    createElement(Composer, { group, members: [member], away }),
    createElement(Composer, { room, away }),
  )));
  await act(async () => {
    for (const input of host!.querySelectorAll("textarea")) {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(input, "@");
      input.setSelectionRange(1, 1);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  const [local, joined] = [...host.querySelectorAll('[role="listbox"]')].map((list) =>
    [...list.querySelectorAll('[role="option"]')].map((row) => ({
      id: row.getAttribute("data-list-press"), text: row.textContent, group: Boolean(row.querySelector("svg.lucide-users")),
      model: row.querySelector("[data-bot-model-line]")?.outerHTML,
    })));
  expect(joined).toEqual(local);
  expect(local.map((row) => row.text)).toEqual([
    "everyoneGroup", "ThimBudAgent", "Pip · Lumo'sPetalOffline", "Wisp · Feni'sAgent", "LumoPerson", "FeniPerson",
  ]);
  expect(local[0].group).toBe(true);
  for (const row of local.slice(1, 3)) expect(row.model).toContain("background-color");
});

it("answers the question on screen with a teammate picked from the @ list", async () => {
  h.bots = [bot("Thim")];
  const ask = (id: string, at: number) => ({
    id, at, role: "bot" as const, kind: "options" as const,
    card: { title: "Choose", subtitle: id, options: ["@Pip", "@Thim"], askUser: true as const, staysOpen: true as const },
  });
  const group: Group = {
    id: "grove", threadId: "grove-thread", name: "Grove", memberIds: ["Thim"],
    messages: [{ id: "start", at: 1, role: "user", kind: "text", text: "Make me something.", sendId: "app-maker-1" }, ask("first", 2), ask("second", 3)],
    defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 0, hosted: { roomId: "r1" },
    room: { name: "Grove", people: [{ id: "p1", name: "Lumo" }], joins: [], teamBots: [{ id: "t1", name: "Pip", owner: "p1", color: "blue", model: { kind: "boxAgent", label: "Petal" } }] },
  };
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(createElement(Composer, { group, members: h.bots })));
  await act(async () => host!.querySelector<HTMLButtonElement>('[aria-label="Previous question"]')!.click());
  const input = host.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(input, "@Pi");
    input.setSelectionRange(3, 3);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const row = host.querySelector<HTMLButtonElement>('[role="option"]')!;
  expect(row.textContent).toBe("Pip · Lumo'sPetalAgent");
  await act(async () => row.click());
  await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(h.dispatch.mock.calls.map(([action]) => action).filter(action => action.type === "sendGroup"))
    .toMatchObject([{ text: "@Pip", mentionIds: ["t1"], mentionAt: [0], questionId: "first" }]);
});

describe.each(["chat", "group"])("%s mention avatars", (context) => {
  it.each([
    { mascotStyle: "icon-01", avatarCrop: "mascot" },
    { avatarUrl: "/api/attachments/123e4567-e89b-12d3-a456-426614174000.webp", avatarCrop: "rounded" },
    { mascotStyle: "teal", avatarCrop: "mascot" },
    {},
  ] satisfies Partial<Bot>[])("matches the bot list for %j", async (picture) => {
    const active = bot("Active");
    const peer = bot("Scout", picture);
    h.bots = [active, peer];
    const group: Group = {
      id: "room", threadId: "room-thread", name: "Room", memberIds: [peer.id], messages: [],
      defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 0,
    };
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(createElement("div", null,
      createElement("div", { "data-reference": "" }, createElement(BotAvatar, { bot: peer, size: 24, state: "happy" })),
      createElement(Composer, context === "chat" ? { bot: active } : { group, members: [peer] }),
    )));
    const input = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(input, "@");
      input.setSelectionRange(1, 1);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const options = [...host.querySelectorAll('[role="option"]')];
    const row = options.find((option) => option.textContent?.includes(peer.name))!;
    expect(row).toBeDefined();
    const reference = host.querySelector("[data-reference]")!;
    const image = row.querySelector("img");
    if (reference.querySelector("img")) {
      expect(image?.outerHTML).toBe(reference.querySelector("img")!.outerHTML);
      expect(row.querySelector(".mascot-avatar")).toBeNull();
    } else {
      expect(image).toBeNull();
      expect(row.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe(peer.name);
      expect([...row.querySelectorAll("path")].map((path) => path.getAttribute("d")))
        .toEqual([...reference.querySelectorAll("path")].map((path) => path.getAttribute("d")));
      expect((row.querySelector(".mascot-avatar") as HTMLElement).style.width).toBe("24px");
    }
    if (context === "group") {
      expect(options[0].textContent).toContain("everyone");
      expect(options[0].querySelector("svg.lucide-users")).not.toBeNull();
      expect(options[0].querySelector("img, .mascot-avatar")).toBeNull();
    }
  });
});
