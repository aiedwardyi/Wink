// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { StoreProvider, useStore, type Group } from "@/state/store";

import { RoomDetailsPanel } from "./RoomDetailsPanel";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const room: Group = { id: "room-b", threadId: "room-b-thread", name: "Launch", memberIds: [], defaultResponder: { kind: "everyone" }, bulletin: "Old", unread: false, createdAt: 1, messages: [] };

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(patched: (body: Partial<Group>) => Response) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("EventSource", FakeEventSource);
  const patches: Array<Promise<unknown>> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url) === "/api/bots?messages=200") return Response.json({ bots: [], groups: [room], computerControl: {} });
    if (String(url) === `/api/groups/${room.id}` && init?.method === "PATCH") {
      const answer = patched(JSON.parse(String(init.body)));
      patches.push(Promise.resolve(answer));
      return answer;
    }
    return Response.json({ error: "not in this test" }, { status: 404 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  let store!: ReturnType<typeof useStore>;
  function Probe() {
    store = useStore();
    const group = store.state.groups.find((each) => each.id === room.id);
    return group ? createElement(RoomDetailsPanel, { group }) : null;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(Probe)))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" });
  });
  await vi.waitFor(() => expect(store.state.hydrated).toBe(true));
  await vi.waitFor(() => expect(host.querySelector("textarea")).not.toBeNull());
  const box = () => host.querySelector("textarea")!;
  const write = async (text: string) => {
    await act(async () => box().focus());
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), text);
      box().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => box().blur());
    await act(async () => {
      await Promise.allSettled(patches);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  return { box, write };
}

describe("room instructions save", () => {
  it("keeps the typed instructions when the PC refuses the save", async () => {
    const ui = await mount(() => Response.json({ error: "no" }, { status: 500 }));
    await ui.write("New plan");
    expect(ui.box().value).toBe("New plan");
  });

  it("lets go of the held instructions once the PC saved them", async () => {
    const ui = await mount((body) => Response.json({ group: { ...room, ...body } }));
    await ui.write("New plan");
    expect(ui.box().value).toBe("New plan");
    expect(localStorage.getItem(`omb-room-bulletin-draft:${room.id}`)).toBeNull();
  });
});
