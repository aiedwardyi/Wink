// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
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

async function mountApp(bots: unknown[], engine: Record<string, unknown> = museEngine, toggled?: ReturnType<typeof bot> & { keepGoing?: { paused: null } }) {
  window.localStorage.setItem("omb-onboarding-done", "true");
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/api/bots?messages=200") return new Response(JSON.stringify({ bots, groups: [] }));
    if (path === "/api/instances") return new Response(JSON.stringify({ instances: [engine] }));
    if (toggled && path.endsWith("/keep-going")) return new Response(JSON.stringify({ bot: toggled }));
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

const LOOP = "M6 6 C5.0 4.35 4.25 3.75 3.25 3.75 a2.05 2.25 0 0 0 0 4.5 c1.0 0 1.75-0.6 2.75-2.25 s1.75-2.25 2.75-2.25 a2.05 2.25 0 0 1 0 4.5 c-1.0 0-1.75-0.6-2.75-2.25 Z";
const loop = (svg: Element | null | undefined) => svg?.querySelector(`path[d="${LOOP}"]`) ?? null;

const sidebarMark = (host: HTMLElement, id: string) =>
  host.querySelector(`[data-sidebar-row-id="${id}"] [data-sidebar-keep-going]`);

describe("keep going mark", () => {
  it("gives simultaneous on marks separate loop gradients", () => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement("div", null,
      ...Array.from({ length: 24 }, (_, key) => createElement(KeepGoingMark, { key, state: "on" })),
      createElement(KeepGoingMark, { state: "paused" }),
    ));
    const grads = [...host.querySelectorAll("linearGradient")];
    expect(grads).toHaveLength(24);
    expect(new Set(grads.map((grad) => grad.id)).size).toBe(24);
    for (const grad of grads) {
      expect(grad.id).toMatch(/^kgmg[a-zA-Z0-9_-]+$/);
      expect(loop(grad.closest("svg"))?.getAttribute("stroke")).toBe(`url(#${grad.id})`);
    }
    expect(host.querySelector("svg:last-child linearGradient")).toBeNull();
  });

  it("draws the Turbine Surge loop: full loop when on, two open arcs when paused, gray loop when off", () => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement("div", null,
      ...(["on", "paused", "off"] as const).map((state) => createElement(KeepGoingMark, { key: state, state })),
    ));
    const [on, paused, off] = [...host.querySelectorAll("svg")];
    expect(on.getAttribute("data-kgm-state")).toBe("on");
    expect(loop(on)?.getAttribute("fill")).toBe("none");
    expect(loop(on)?.getAttribute("stroke")).toMatch(/^url\(#kgmg/);
    expect(paused.getAttribute("data-kgm-state")).toBe("paused");
    expect(loop(paused)).toBeNull();
    const arcs = [...paused.querySelectorAll("path")];
    expect(arcs).toHaveLength(2);
    for (const arc of arcs) {
      expect(arc.getAttribute("stroke")).toBe("currentColor");
      expect(arc.getAttribute("d")).not.toMatch(/Z$/);
    }
    expect(off.getAttribute("data-kgm-state")).toBe("off");
    expect(loop(off)?.getAttribute("stroke")).toBe("currentColor");
    expect(host.querySelector("mask, circle")).toBeNull();
  });

  it("plays the turn-on burst once, never at rest, on a bot switch, or under reduced motion", async () => {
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
    expect(html("header", 1)).toContain("data-kgm-burst");
    expect(html("header", 0)).not.toContain("data-kgm-burst");

    reduced = true;
    const onDone = vi.fn();
    const burstHost = document.body.appendChild(document.createElement("div"));
    const burstRoot = createRoot(burstHost);
    try {
      await act(async () => burstRoot.render(createElement(KeepGoingMark, { state: "on", surface: "header", burstKey: 1, onBurstDone: onDone })));
      expect(onDone).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => burstRoot.unmount());
      burstHost.remove();
    }
  });

  it("keeps the header wrap block-level so the burst adds no line box", () => {
    const style = document.head.appendChild(document.createElement("style"));
    style.textContent = readFileSync(join(process.cwd(), "src/components/KeepGoingMark.css"), "utf8");
    const host = document.body.appendChild(document.createElement("div"));
    host.innerHTML = renderToStaticMarkup(createElement(KeepGoingMark, { state: "on", surface: "header", burstKey: 1 }));
    try {
      expect(getComputedStyle(host.firstElementChild!).display).toBe("flex");
    } finally {
      host.remove();
      style.remove();
    }
  });

  it("bursts in the header and Settings on turn-on, then clears both", async () => {
    const finish: Array<() => void> = [];
    const original = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
    Object.defineProperty(Element.prototype, "animate", {
      configurable: true,
      value: () => ({ finished: new Promise<void>((done) => finish.push(done)), cancel: () => {} }),
    });
    const off = bot("off", { keepGoing: null });
    const { host, unmount } = await mountApp([off], museEngine, { ...off, keepGoing: { paused: null } });
    try {
      await vi.waitFor(() => expect(host.querySelector('button[title="Open off\'s profile"]')).not.toBeNull());
      await act(async () => host.querySelector<HTMLButtonElement>('button[title="Open off\'s profile"]')!.click());
      await vi.waitFor(() => expect(host.querySelector('[data-settings-keep-going] [role="switch"]')).not.toBeNull());
      await act(async () => host.querySelector<HTMLButtonElement>('[data-settings-keep-going] [role="switch"]')!.click());
      const bursts = () => ["[data-chat-keep-going]", "[data-settings-keep-going]"]
        .map((surface) => host.querySelectorAll(`${surface} [data-kgm-burst]`).length);
      await vi.waitFor(() => expect(bursts()).toEqual([1, 1]));
      await act(async () => finish.forEach((done) => done()));
      await vi.waitFor(() => expect(bursts()).toEqual([0, 0]));
    } finally {
      await unmount();
      if (original) Object.defineProperty(Element.prototype, "animate", original);
      else Reflect.deleteProperty(Element.prototype, "animate");
    }
  });

  it("shows a failed save beside the switch so the person can try Off again", async () => {
    const { host, unmount } = await mountApp([bot("on", { keepGoing: { paused: null } })]);
    try {
      const mark = () => host.querySelector<HTMLButtonElement>("[data-chat-keep-going]");
      await vi.waitFor(() => expect(mark()).not.toBeNull());
      await act(async () => mark()!.click());
      const toggle = () => host.querySelector<HTMLButtonElement>('[data-settings-keep-going] [role="switch"]');
      await vi.waitFor(() => expect(toggle()).not.toBeNull());
      const error = "Agentic Mode is off, but Wink could not save that. Try again before you restart.";
      vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ error }), { status: 409 }));
      await act(async () => toggle()!.click());
      await vi.waitFor(() => expect(host.querySelector("[data-settings-keep-going]")?.textContent).toContain(error));
      expect(toggle()!.disabled).toBe(false);
      expect(toggle()!.getAttribute("aria-checked")).toBe("true");
    } finally {
      await unmount();
    }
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
      expect(loop(sidebarMark(host, "on")?.querySelector("svg"))).not.toBeNull();
      expect(sidebarMark(host, "paused")?.getAttribute("data-sidebar-keep-going")).toBe("paused");
      expect(sidebarMark(host, "paused")?.getAttribute("aria-label")).toBe("Agentic Mode paused");
      expect(loop(sidebarMark(host, "paused")?.querySelector("svg"))).toBeNull();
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
      expect(mark()?.querySelector("svg")?.getAttribute("data-kgm-state")).toBe("on");
      expect(loop(mark()?.querySelector("svg"))).not.toBeNull();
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
      expect(mark?.querySelectorAll("svg path")).toHaveLength(2);
      expect(loop(mark?.querySelector("svg"))).toBeNull();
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
