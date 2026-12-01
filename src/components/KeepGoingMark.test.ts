// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "../App";
import { modelFamilyAccent } from "../lib/model-chip";
import { KeepGoingMark, useKeepGoingIgnite, type KeepGoingMarkState } from "./KeepGoingMark";

class FakeEventSource {
  static current: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();

  constructor() {
    FakeEventSource.current = this;
  }
}

const bot = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  threadId: `${id}-thread`,
  name: id,
  messages: [],
  modelSelection: { instanceId: "muse", model: "muse-spark" },
  ...extra,
});

afterEach(() => {
  window.localStorage.removeItem("omb-onboarding-done");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const museEngine = {
  instanceId: "muse",
  driverKind: "museAgent",
  displayName: "Meta Muse",
  snapshot: { state: "available" },
  models: { default: "muse-spark", options: [{ id: "muse-spark", label: "Meta Muse" }] },
};

async function mountApp(bots: unknown[], engine: Record<string, unknown> = museEngine) {
  window.localStorage.setItem("omb-onboarding-done", "true");
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/api/bots?messages=200") return new Response(JSON.stringify({ bots, groups: [] }));
    if (path === "/api/instances") return new Response(JSON.stringify({ instances: [engine] }));
    return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(App)));
  await act(async () => FakeEventSource.current!.onmessage?.({
    data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
    lastEventId: "",
  }));
  return {
    host,
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

const BOLT_CUT = "M6.75 2.0 L3.4 6.55 H5.85 L5.2 10.0 L8.6 5.45 H6.15 Z";

const sidebarMark = (host: HTMLElement, id: string) =>
  host.querySelector(`[data-sidebar-row-id="${id}"] [data-sidebar-keep-going]`);

describe("keep going mark", () => {
  it("gives simultaneous solid marks separate bolt cutout masks", () => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement("div", null,
      ...Array.from({ length: 24 }, (_, key) => createElement(KeepGoingMark, { key, state: "on" })),
      createElement(KeepGoingMark, { state: "paused" }),
    ));
    const masks = [...host.querySelectorAll("mask")];
    expect(masks).toHaveLength(24);
    expect(new Set(masks.map((mask) => mask.id)).size).toBe(24);
    expect(new Set([...host.querySelectorAll("linearGradient")].map((grad) => grad.id)).size).toBe(24);
    for (const mask of masks) {
      expect(mask.id).toMatch(/^kgm[a-zA-Z0-9_-]+$/);
      expect(mask.querySelector('path[fill="#000"]')?.getAttribute("d")).toBe(BOLT_CUT);
      expect(mask.parentElement?.querySelector("path[mask]")?.getAttribute("mask")).toBe(`url(#${mask.id})`);
    }
    const paused = host.querySelector("svg:last-child")!;
    expect(paused.querySelector("mask")).toBeNull();
    expect(paused.querySelector('path[fill="none"]')?.getAttribute("stroke")).toBe("currentColor");
    expect(paused.querySelector('path[fill="currentColor"]')).not.toBeNull();
  });

  it("draws a bolt badge: filled when on, outlined when paused, gray when off", () => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement("div", null,
      ...(["on", "paused", "off"] as const).map((state) => createElement(KeepGoingMark, { key: state, state })),
    ));
    const [on, paused, off] = [...host.querySelectorAll("svg")];
    expect(on.getAttribute("data-kgm-state")).toBe("on");
    expect(on.querySelector("path[mask]")?.getAttribute("fill")).toMatch(/^url\(#kgmg/);
    expect(paused.getAttribute("data-kgm-state")).toBe("paused");
    expect(paused.querySelector("mask")).toBeNull();
    expect(off.getAttribute("data-kgm-state")).toBe("off");
    expect(off.querySelector("path[mask]")?.getAttribute("fill")).toBe("currentColor");
    expect(host.querySelector("circle")).toBeNull();
  });

  it("plays the turn-on flourish once, never at rest, on a bot switch, or under reduced motion", async () => {
    let reduced = false;
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: reduced && query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
    let burst = -1;
    function Probe({ botId, state }: { botId: string; state: KeepGoingMarkState | null }) {
      burst = useKeepGoingIgnite(botId, state).burstKey;
      return null;
    }
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const show = (botId: string, state: KeepGoingMarkState | null) => act(async () => root.render(createElement(Probe, { botId, state })));
    try {
      await show("a", "on");
      expect(burst).toBe(0);
      await show("a", null);
      await show("a", "on");
      expect(burst).toBe(1);
      await show("b", "on");
      expect(burst).toBe(0);
      await show("b", "paused");
      reduced = true;
      await show("b", "on");
      expect(burst).toBe(0);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }

    const html = (surface: "header" | "settings", burstKey: number) =>
      renderToStaticMarkup(createElement(KeepGoingMark, { state: "on", surface, burstKey }));
    expect(html("settings", 1)).toContain("data-kgm-burst");
    expect(html("settings", 0)).not.toContain("data-kgm-burst");
    expect(html("header", 1)).not.toContain("data-kgm-burst");
  });

  it("marks the avatar solid when on, hollow when paused, and not at all when off", async () => {
    const { host, unmount } = await mountApp([
      bot("on", { keepGoing: { paused: null } }),
      bot("paused", { keepGoing: { paused: "no-progress" } }),
      bot("off", { keepGoing: null }),
    ]);
    try {
      await vi.waitFor(() => expect(host.querySelector('[data-sidebar-row-id="off"]')).not.toBeNull());
      expect(sidebarMark(host, "on")?.getAttribute("data-sidebar-keep-going")).toBe("on");
      expect(sidebarMark(host, "on")?.getAttribute("aria-label")).toBe("Agentic Mode on");
      expect(sidebarMark(host, "on")?.querySelector("svg")?.getAttribute("data-kgm-surface")).toBe("sidebar");
      expect(sidebarMark(host, "on")?.querySelector("path[mask]")).not.toBeNull();
      expect(sidebarMark(host, "paused")?.getAttribute("data-sidebar-keep-going")).toBe("paused");
      expect(sidebarMark(host, "paused")?.getAttribute("aria-label")).toBe("Agentic Mode paused");
      expect(sidebarMark(host, "paused")?.querySelector("path[mask]")).toBeNull();
      expect(sidebarMark(host, "off")).toBeNull();
    } finally {
      await unmount();
    }
  });

  it("wears the same red on every engine when on", async () => {
    const ON_RED = "#ed6549";
    for (const driverKind of ["claudeAgent", "codex", "geminiAgent", "museAgent", "grokAgent", "somethingNew"]) {
      const engine = { ...museEngine, instanceId: driverKind, driverKind, displayName: driverKind };
      const { host, unmount } = await mountApp(
        [bot("on", { modelSelection: { instanceId: driverKind, model: "muse-spark" }, keepGoing: { paused: null } })],
        engine,
      );
      try {
        const accent = (svg: Element | null | undefined) => (svg as SVGElement | null)?.style.getPropertyValue("--kg-accent");
        await vi.waitFor(() => expect(host.querySelector("[data-chat-keep-going]")).not.toBeNull());
        await vi.waitFor(() =>
          expect(host.querySelector<HTMLElement>("[data-sidebar-model-dot]")?.style.backgroundColor).toBe(modelFamilyAccent(driverKind)),
        );
        const header = host.querySelector<HTMLButtonElement>("[data-chat-keep-going]")!;
        expect([driverKind, header.style.getPropertyValue("--kg-accent")]).toEqual([driverKind, ON_RED]);
        expect([driverKind, accent(header.querySelector("svg"))]).toEqual([driverKind, ON_RED]);
        expect([driverKind, accent(sidebarMark(host, "on")?.querySelector("svg"))]).toEqual([driverKind, ON_RED]);
        await act(async () => header.click());
        await vi.waitFor(() => expect(host.querySelector("[data-settings-keep-going] svg")).not.toBeNull());
        expect([driverKind, accent(host.querySelector("[data-settings-keep-going] svg"))]).toEqual([driverKind, ON_RED]);
      } finally {
        await unmount();
      }
    }
  });

  it("shows the header mark for the open bot and opens its Keep going setting", async () => {
    const { host, unmount } = await mountApp([bot("on", { keepGoing: { paused: null } })]);
    try {
      const mark = () => host.querySelector<HTMLButtonElement>("[data-chat-keep-going]");
      await vi.waitFor(() => expect(mark()).not.toBeNull());
      expect(mark()?.getAttribute("data-chat-keep-going")).toBe("on");
      expect(mark()?.classList.contains("kgm-header-apex")).toBe(true);
      expect(mark()?.querySelector("svg")?.getAttribute("data-kgm-state")).toBe("on");
      expect(mark()?.getAttribute("aria-label")).toBe("Agentic Mode on. Turn it off in Bot Details.");
      expect(mark()?.getAttribute("title")).toBe("Agentic Mode on. Turn it off in Bot Details.");
      expect(host.querySelector("[data-settings-keep-going]")).toBeNull();
      const scrolled: Element[] = [];
      vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
        scrolled.push(this);
      });
      await act(async () => mark()!.click());
      await vi.waitFor(() => expect(host.querySelector("[data-settings-keep-going]")).not.toBeNull());
      await vi.waitFor(() => expect(scrolled).toContain(host.querySelector("[data-settings-keep-going]")));
      expect(host.querySelector('[data-settings-keep-going] [role="switch"]')?.getAttribute("aria-checked")).toBe("true");
    } finally {
      await unmount();
    }
  });

  it("labels a paused header mark and drops it when off", async () => {
    const paused = await mountApp([bot("paused", { keepGoing: { paused: "bot-paused" } })]);
    try {
      await vi.waitFor(() => expect(paused.host.querySelector("[data-chat-keep-going]")).not.toBeNull());
      const mark = paused.host.querySelector("[data-chat-keep-going]");
      expect(mark?.getAttribute("aria-label")).toBe("Agentic Mode paused. Turn it off in Bot Details.");
      expect(mark?.getAttribute("title")).toBe("Agentic Mode paused. Turn it off in Bot Details.");
      expect(mark?.classList.contains("kgm-header-apex")).toBe(false);
    } finally {
      await paused.unmount();
    }
    const off = await mountApp([bot("off", { keepGoing: null })]);
    try {
      await vi.waitFor(() => expect(off.host.querySelector("[data-orbit-composer]")).not.toBeNull());
      expect(off.host.querySelector("[data-chat-keep-going]")).toBeNull();
    } finally {
      await off.unmount();
    }
  });

  it("says where to turn the header mark off in Korean", async () => {
    window.localStorage.setItem("omb-locale", "ko");
    try {
      for (const [state, text] of [
        ["on", "에이전트 모드 켜짐. 봇 세부 정보에서 끌 수 있어요."],
        ["paused", "에이전트 모드 일시 중지됨. 봇 세부 정보에서 끌 수 있어요."],
      ] as const) {
        const app = await mountApp([bot(state, { keepGoing: { paused: state === "paused" ? "no-progress" : null } })]);
        try {
          await vi.waitFor(() => expect(app.host.querySelector("[data-chat-keep-going]")).not.toBeNull());
          const mark = app.host.querySelector("[data-chat-keep-going]");
          expect(mark?.getAttribute("data-chat-keep-going")).toBe(state);
          expect(mark?.getAttribute("aria-label")).toBe(text);
          expect(mark?.getAttribute("title")).toBe(text);
        } finally {
          await app.unmount();
        }
      }
    } finally {
      window.localStorage.removeItem("omb-locale");
    }
  });
});
