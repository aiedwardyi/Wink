// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { PromptBanner } from "./PromptBanner";

it("staggers individual chevron and cursor marks from left to right", () => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(PromptBanner, { transcriptKey: "test", cell: 14, intro: null }));

  for (const selector of ['[fill="var(--prompt-chevron)"] > .prompt-banner-stroke', '[fill="var(--prompt-cursor)"].prompt-banner-stroke']) {
    const marks = [...host.querySelectorAll<SVGTextElement>(`${selector} > text`)];
    const row = marks.filter((mark) => mark.getAttribute("y") === marks[0].getAttribute("y"));
    const delays = row.map((mark) => Number.parseFloat(mark.style.animationDelay));

    expect(delays.length).toBeGreaterThan(1);
    expect(delays.every((delay, i) => i === 0 || delay > delays[i - 1])).toBe(true);
  }
});

describe("the dots while a bot works", () => {
  const page = document.documentElement;
  let host: HTMLElement;
  let root: Root;
  let animate: MockInstance<Element["animate"]>;
  let reduce = false;
  let chat = 0;

  const show = (props: Partial<ComponentProps<typeof PromptBanner>>) => act(async () => {
    root.render(createElement(PromptBanner, { transcriptKey: `chat-${chat}`, cell: 14, intro: null, backdrop: true, ...props }));
  });
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const strips = () => [...host.querySelectorAll("[data-prompt-light] > svg")];
  /** How many times the light has started; every strip takes part in each. */
  const lights = () => animate.mock.contexts.filter((strip) => strip === strips()[0]).length;
  const lightEnds = () => act(async () => { for (const { value } of animate.mock.results) value.finish(); });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "requestAnimationFrame", "cancelAnimationFrame"] });
    reduce = false;
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce") && reduce, addEventListener() {}, removeEventListener() {} }));
    animate = vi.spyOn(Element.prototype, "animate");
    chat++;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    page.removeAttribute("data-orbit-idle");
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("brings the light again and again, lets the last one finish and leaves the art as it was", async () => {
    await show({});
    const atRest = host.innerHTML;
    await show({ working: true });
    await pass(100);
    expect(lights()).toBe(1);
    await pass(2000);
    expect(lights()).toBe(2);
    await pass(2000);
    expect(lights()).toBe(3);

    await show({ working: false });
    expect(strips().length).toBeGreaterThan(0);
    await pass(10_000);
    expect(lights()).toBe(3);
    await lightEnds();
    expect(host.innerHTML).toBe(atRest);
  });

  it("reaches every mark once a light, when the opening does", async () => {
    const opening = document.createElement("div");
    opening.innerHTML = renderToStaticMarkup(createElement(PromptBanner, { transcriptKey: "opening", cell: 14, intro: null }));
    const at = new Map([...opening.querySelectorAll<SVGTextElement>(".prompt-banner-mark")].map((mark) => [`${mark.getAttribute("x")} ${mark.getAttribute("y")}`, Number.parseFloat(mark.style.animationDelay)]));

    await show({ working: true });
    await pass(100);
    const lit = strips().flatMap((strip, i) => {
      const own = strip.querySelector(".prompt-light-rest")!;
      const [x, y] = ["x", "y"].map((name) => own.getAttribute(name)!.split(" "));
      return y.filter((_, glyph) => glyph % 2 === 0).map((row, mark) => ({ key: `${x[mark * 2]} ${x[mark * 2 + 1]} ${row}`, run: animate.mock.calls[i] }));
    });
    expect(lit.map(({ key }) => key).toSorted()).toEqual([...at.keys()].toSorted());
    for (const { key, run: [frames, duration] } of lit) {
      const delay = Math.round(at.get(key)! / 32) * 32;
      // One clock for every strip: 1510ms, no delay of its own.
      expect(duration).toBe(1510);
      expect(frames).toMatchObject([
        { opacity: 0 },
        { opacity: 0, offset: delay / 1510 },
        { opacity: 1, offset: (delay + 390 * 0.32) / 1510 },
        { opacity: 0, offset: (delay + 390) / 1510 },
        { opacity: 0 },
      ]);
    }
  });

  it("starts at once in a chat whose bot is at work already, but after the opening's own light in a new empty one", async () => {
    await show({ backdrop: false, working: true });
    await pass(1900);
    expect(lights()).toBe(0);
    await pass(200);
    expect(lights()).toBe(1);
    await act(async () => root.render(null));
    await show({ backdrop: false, working: true });
    await pass(100);
    expect(lights()).toBe(1);
  });

  it.each(["blur", "hidden"])("starts no light while the window rests (%s), and goes on after", async (idle) => {
    await show({ working: true });
    await pass(100);
    page.setAttribute("data-orbit-idle", idle);
    await pass(10_000);
    expect(lights()).toBe(1);
    page.removeAttribute("data-orbit-idle");
    await pass(100);
    expect(lights()).toBe(2);
  });

  it("rests after 30s of one turn and plays again in the next", async () => {
    await show({ working: true });
    await pass(120_000);
    expect(lights()).toBe(15);
    await lightEnds();
    await show({ working: false });
    expect(strips()).toHaveLength(0);
    await show({ working: true });
    await pass(100);
    expect(lights()).toBe(1);
  });

  it("never plays under reduced motion", async () => {
    reduce = true;
    await show({ working: true });
    await pass(10_000);
    expect(animate).not.toHaveBeenCalled();
  });
});
