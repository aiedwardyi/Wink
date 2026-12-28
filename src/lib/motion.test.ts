import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Wink's motion rules: one arrow rule, every collapse and expand on IBM Carbon's
// productive motion (src/motion.css), the terminal's quick slide, reduced motion instant.
const src = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => (existsSync(join(src, path)) ? readFileSync(join(src, path), "utf8") : "");
const motionCss = read("motion.css");
const styles = read("styles.css");
const theme = motionCss.match(/@theme static \{([^}]*)\}/)?.[1] ?? "";
const token = (name: string) => theme.match(new RegExp(`--${name}: ([^;]+);`))?.[1];
const rule = (selector: string) => motionCss.match(new RegExp(`(?:^|\\n)${selector.replace(/[[\]()*.]/g, "\\$&")} \\{([^}]*)\\}`))?.[1] ?? "";

describe("shared motion tokens", () => {
  it("ports Carbon's productive motion as five tokens that every bare transition uses", () => {
    expect(styles).toContain('@import "./motion.css";');
    // @carbon/motion 11.55.0: duration-fast-02, moderate-01, moderate-02 and the productive curves
    expect(token("motion-fast")).toBe("110ms");
    expect(token("motion-moderate")).toBe("150ms");
    expect(token("motion-large")).toBe("240ms");
    expect(["fold", "opacity", "color", "progress", "slide", "fade", "caption-delay"].map(name => token(`motion-start-${name}`)))
      .toEqual([".4s", ".28s", ".25s", ".42s", ".46s", ".34s", ".03s"]);
    expect(token("ease-standard")).toBe("cubic-bezier(0.2, 0, 0.38, 0.9)");
    expect(token("ease-exit")).toBe("cubic-bezier(0.2, 0, 1, 0.9)");
    expect(token("default-transition-duration")).toBe("var(--motion-fast)");
    expect(token("default-transition-timing-function")).toBe("var(--ease-standard)");
  });

  it("times every surface by the tokens alone, with no number of its own", () => {
    expect(theme.match(/\d+ms/g)).toEqual(["110ms", "150ms", "240ms"]);
    for (const name of ["panel-in", "pop-in", "fade-in"]) expect(token(`animate-${name}`)).toBe(`${name} var(--motion-moderate) var(--ease-entrance)`);
    expect(token("animate-tip-in")).toBe("tip-in var(--motion-fast) var(--ease-entrance)");
    const rules = motionCss.replace(/@theme static \{[^}]*\}/, "").replace(/\/\*[\s\S]*?\*\//g, "");
    // the only literal durations left are the reduced-motion zeros
    expect(rules.match(/\b\d*\.?\d+m?s\b/g)).toEqual(["0s", "0s", "0s"]);
    expect(rules).not.toContain("cubic-bezier(");
  });

  it("drives script motion from the same tokens", async () => {
    const motion = await import("./motion");
    const { PRESENCE_EXIT_MS } = await import("./use-presence");
    expect(`${motion.MOTION_FAST_MS}ms`).toBe(token("motion-fast"));
    expect(`${motion.MOTION_MODERATE_MS}ms`).toBe(token("motion-moderate"));
    expect(`${motion.MOTION_LARGE_MS}ms`).toBe(token("motion-large"));
    expect(motion.EASE_STANDARD).toBe(token("ease-standard"));
    expect(motion.EASE_EXIT).toBe(token("ease-exit"));
    expect(PRESENCE_EXIT_MS).toBe(motion.MOTION_FAST_MS);
  });

  it("keeps the two shared curves and the original start card curves", async () => {
    expect(theme.match(/cubic-bezier\([^)]*\)/g)).toEqual([
      token("ease-standard"), token("ease-exit"), token("ease-start-slide"), token("ease-start-progress"),
    ]);
    expect(token("ease-start-slide")).toBe("cubic-bezier(.22,.8,.24,1)");
    expect(token("ease-start-progress")).toBe("cubic-bezier(.4,0,.2,1)");
    expect(token("ease-start-fade")).toBe("ease");
    expect(token("ease-entrance")).toBe("var(--ease-standard)");
    expect(token("ease-soft")).toBe("var(--ease-standard)");
    const motion = await import("./motion");
    expect(motion.EASE_ENTRANCE).toBe(motion.EASE_STANDARD);
    expect(motion.EASE_SOFT).toBe(motion.EASE_STANDARD);
  });

  it("lands a docked panel with the fold, its shell opaque from the first frame", () => {
    expect(token("animate-panel-slide")).toBe("panel-slide var(--motion-large) var(--ease-standard)");
    expect(motionCss).toMatch(/@keyframes panel-slide \{\s*from \{ translate: var\(--panel-dx, 28px\) 0; \}\s*\}/);
    expect(read("components/SettingsPanel.tsx")).toContain("md:animate-panel-slide md:*:animate-fade-in");
  });

  it("keeps the swipe follow-through on its own spring, carrying the finger's speed", async () => {
    const { SWIPE_MOTION_MS, SWIPE_SPRING } = await import("./phone-swipe");
    expect(SWIPE_MOTION_MS).toBe(260);
    expect(SWIPE_SPRING).toBe("cubic-bezier(0.22, 1, 0.36, 1)");
  });

  it("makes everything instant under reduced motion", () => {
    const reduce = motionCss.match(/@media \(prefers-reduced-motion: reduce\) \{\s*:root \{([^}]*)\}/)?.[1] ?? "";
    expect(reduce.match(/--[\w-]+: 0s;/g)).toEqual(["--motion-fast: 0s;", "--motion-moderate: 0s;", "--motion-large: 0s;"]);
  });

  it("resets transitions to 0s under reduced motion, never a tiny duration, and lets progress keep time", () => {
    const reset = styles.match(/:where\(:not\(\[data-progress\]\)\),\s*::before,\s*::after \{([^}]*)\}/)?.[1] ?? "";
    expect(reset).toContain("transition-duration: 0s !important;");
    expect(styles).not.toContain("0.01ms");
    expect(read("components/LiveCallBar.tsx")).toMatch(/data-live-call-time-left\s+data-progress/);
  });
});

describe("collapse and expand", () => {
  it("snaps dock layout and moves it with transform instead of transitioning width", () => {
    const docks = [styles, read("components/VerifyWatch.css"), read("components/ShowPane.css")];
    for (const css of docks) {
      const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
      for (const [, selector, declarations] of rules) {
        if (!/\.verify-watch\b|\.show-pane\b|\.orbit-terminal-overlay\b/.test(selector)) continue;
        expect(declarations, `${selector.trim()}: snap the dock width and slide with transform or translate`)
          .not.toMatch(/transition(?:-property)?:(?:[^;]*[\s,])?(?:all|width|margin-left)(?=[\s,;]|$)/);
      }
    }
  });

  it("slides the terminal in from the right and back out in 120ms, instant under reduced motion", () => {
    const closed = styles.match(/\.orbit-terminal-overlay \{([^}]*)\}/)?.[1] ?? "";
    const open = styles.match(/\.orbit-terminal-overlay\[data-open="true"\] \{([^}]*)\}/)?.[1] ?? "";
    expect(closed).toContain("transform: translateX(100%);");
    expect(closed).toContain("transition: transform 120ms ease-out, visibility 0s 120ms;");
    expect(open).toContain("transform: translateX(0);");
    expect(open).toContain("transition-delay: 0s;");
    expect(open).toContain("animation: terminal-enter 120ms ease-out;");
    expect(styles).toMatch(/@keyframes terminal-enter \{\s*from \{ transform: translateX\(100%\); \}\s*to \{ transform: translateX\(0\); \}\s*\}/);
    const reset = styles.match(/@media \(prefers-reduced-motion: reduce\) \{[^@]*:where\(:not\(\[data-progress\]\)\),\s*::before,\s*::after \{([^}]*)\}/)?.[1] ?? "";
    for (const line of ["animation: none !important;", "transition-duration: 0s !important;", "transition-delay: 0ms !important;"]) expect(reset).toContain(line);
    expect(read("App.tsx")).toMatch(/<div className="orbit-terminal-overlay [^"]*"(?![^>]*data-progress)[^>]*>/);
  });

  it("slides a closing side panel out toward its edge while the chat takes its width back at once", () => {
    expect(rule("[data-side-panel][data-closing]")).toContain("animation-name: panel-out;");
    expect(rule("[data-board-view][data-closing]")).toContain("animation-name: panel-out;");
    expect(motionCss).toMatch(/@keyframes panel-out \{\s*to \{ transform: translateX\(var\(--panel-dx, 28px\)\); opacity: 0; \}/);
    expect(rule("[data-closing]")).toContain("fade-out var(--motion-fast) var(--ease-exit) forwards");
    expect(styles).not.toMatch(/\[data-settings-panel\]\[data-closing\] \{\s*display: none/);
    const settings = read("components/SettingsPanel.tsx").match(/<aside [^>]*data-settings-panel=""[^>]*>/)?.[0] ?? "";
    expect(settings).toContain('data-side-panel={inPane ? undefined : ""}');
    expect(settings).toContain("data-closing={closing || undefined}");
    expect(settings).toMatch(/className=\{inPane \? "[^"]*" : cn\(slideIn && "[^"]*", "[^"]*md:data-closing:-ml-\[400px\]/);
    expect(read("components/InspectorPanel.tsx")).toMatch(/<aside [^>]*data-side-panel=""[^>]*data-closing:-ml-\[460px\]/);
  });

  it("lets every side panel of a fixed width cover a phone, also while it closes", () => {
    const panels = readdirSync(join(src, "components")).filter((name) => name.endsWith(".tsx"))
      .flatMap((name) => read(`components/${name}`).match(/<aside [^>]*data-side-panel=[^>]* w-\[\d+px\][^>]*>/g)?.map((tag) => ({ name, tag })) ?? []);
    expect(panels.length).toBeGreaterThanOrEqual(3);
    for (const { name, tag } of panels) {
      expect(tag, `${name} is wider than a phone: give it the max-md: classes of SettingsPanel`).toContain(" max-md:absolute max-md:inset-y-0 max-md:right-0 max-md:z-30 max-md:w-full");
      expect(tag, `${name}: data-closing: beats max-md: on a phone, write md:data-closing:`).not.toMatch(/[\s"]data-closing:/);
    }
  });

  it("folds by the grid track on the tokens, clipping only while it moves", () => {
    expect(rule("[data-fold]")).toContain("grid-template-rows: 1fr;");
    expect(rule("[data-fold] > *")).toContain("min-height: 0;");
    expect(rule('[data-fold="opening"]')).toContain("fold-open var(--motion-moderate) var(--ease-standard)");
    expect(rule('[data-fold="closing"]')).toContain("fold-close var(--motion-fast) var(--ease-standard) forwards");
    expect(rule('[data-fold="closing"]')).toContain("pointer-events: none;");
    expect(motionCss).not.toMatch(/\[data-fold\] > \* \{[^}]*overflow/);
  });

  it.each([
    "ActivityRun", "ChatView", "EngineConnect", "EnginesSettings", "InspectorPanel",
    "MemorySaveChip", "PhoneLinkSettings", "SettingsModal", "SettingsPanel", "SkinPicker", "WorkerRows",
  ])("folds %s's disclosure content instead of snapping it", (name) => {
    expect(read(`components/${name}.tsx`)).toMatch(/<Fold open=\{/);
  });
});

describe("one arrow rule", () => {
  // Carbon: a fold's chevron points down while closed and turns up when open; right is for going somewhere.
  it.each([
    "ActivityRun", "ChatView", "InspectorPanel", "MemoryGroups", "MemorySaveChip", "ModelPicker",
    "SettingsModal", "SidebarSectionHeader", "SkinPicker", "WorkerRows",
  ])("turns %s's fold chevron down to up", (name) => {
    const source = read(`components/${name}.tsx`);
    expect(source).toMatch(/<ChevronDown[^>]*rotate-180/);
    expect(source).not.toContain("rotate-90");
  });
});
