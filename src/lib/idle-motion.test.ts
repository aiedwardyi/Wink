// @vitest-environment happy-dom
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { startIdleMotion } from "./idle-motion";

const root = document.documentElement;
const src = join(dirname(fileURLToPath(import.meta.url)), "..");
// Endless loops allowed to run in the background: step carets tick twice a second, nothing renders maus-motion, and the quick model picker only mounts while open.
const BACKGROUND_LOOPS = new Set([
  "term-blink",
  "glass-blink",
  "maus-working-body",
  "maus-working-orbit",
  "maus-working-dot",
  "quick-glow-drift",
  "quick-neon-pulse",
  "quick-neon-spin",
  "quick-aurora-pulse",
  "quick-bar-breathe",
  "quick-thumb-pulse",
]);

const topLevel = (text: string) => text.split(/,(?![^(]*\))/).map((part) => part.trim()).filter(Boolean);
const flat = (selector: string) => selector.replace(/\s+/g, " ").replace(/ ?> ?/g, " > ");

function cssRules(css: string) {
  const rules: { selector: string; body: string }[] = [];
  const open: string[] = [];
  let text = "";
  for (const ch of css.replace(/\/\*[\s\S]*?\*\//g, "")) {
    if (ch === "{") {
      open.push(text.slice(text.lastIndexOf(";") + 1).trim());
      text = "";
    } else if (ch === "}") {
      const selector = open.pop() ?? "";
      if (!selector.startsWith("@") && !open.some((at) => at.startsWith("@keyframes"))) rules.push({ selector, body: text });
      text = "";
    } else text += ch;
  }
  return rules;
}

afterEach(() => {
  root.removeAttribute("data-orbit-idle");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function focused() {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
}

describe("idle motion attribute", () => {
  it("keeps a move into a chat from reaching window activation listeners", () => {
    focused();
    const frame = document.body.appendChild(document.createElement("iframe"));
    frame.dataset.t3Screen = "one";
    const stop = startIdleMotion(root);
    const listener = vi.fn();
    window.addEventListener("blur", listener);
    try {
      frame.focus();
      window.dispatchEvent(new FocusEvent("blur"));
      expect(listener).not.toHaveBeenCalled();
      expect(root.hasAttribute("data-orbit-idle")).toBe(false);
    } finally {
      window.removeEventListener("blur", listener);
      stop();
      frame.remove();
    }
  });

  it("sets data-orbit-idle on blur and on hidden, and clears it on focus", () => {
    focused();
    const stop = startIdleMotion(root);
    expect(root.hasAttribute("data-orbit-idle")).toBe(false);
    window.dispatchEvent(new Event("blur"));
    expect(root.getAttribute("data-orbit-idle")).toBe("blur");
    window.dispatchEvent(new PointerEvent("pointerdown"));
    expect(root.hasAttribute("data-orbit-idle")).toBe(true);
    window.dispatchEvent(new Event("focus"));
    expect(root.hasAttribute("data-orbit-idle")).toBe(false);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(root.getAttribute("data-orbit-idle")).toBe("hidden");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    expect(root.hasAttribute("data-orbit-idle")).toBe(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(root.hasAttribute("data-orbit-idle")).toBe(false);
    stop();
  });

  it("re-reads focus on a visibility change with no focus or blur event", () => {
    focused();
    const stop = startIdleMotion(root);
    window.dispatchEvent(new Event("blur"));
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(root.hasAttribute("data-orbit-idle")).toBe(false);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(root.getAttribute("data-orbit-idle")).toBe("blur");
    stop();
  });

  it.each(["visible", "hidden"] as const)("initializes an unfocused %s document", (visibility) => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(visibility);
    const stop = startIdleMotion(root);
    expect(root.getAttribute("data-orbit-idle")).toBe(visibility === "visible" ? "blur" : "hidden");
    stop();
    expect(root.hasAttribute("data-orbit-idle")).toBe(false);
  });

  it("keeps a hidden document paused through focus and blur events", () => {
    focused();
    const stop = startIdleMotion(root);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    expect(root.getAttribute("data-orbit-idle")).toBe("hidden");
    window.dispatchEvent(new Event("blur"));
    expect(root.getAttribute("data-orbit-idle")).toBe("hidden");
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(root.getAttribute("data-orbit-idle")).toBe("blur");
    stop();
    window.dispatchEvent(new Event("blur"));
    expect(root.hasAttribute("data-orbit-idle")).toBe(false);
  });

  it("never sets data-orbit-idle while focused with no input", () => {
    vi.useFakeTimers();
    focused();
    const stop = startIdleMotion(root);
    vi.advanceTimersByTime(120_000);
    expect(root.hasAttribute("data-orbit-idle")).toBe(false);
    window.dispatchEvent(new PointerEvent("pointermove"));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    vi.advanceTimersByTime(120_000);
    expect(root.hasAttribute("data-orbit-idle")).toBe(false);
    stop();
  });

  it("pauses background loops and leaves the needs-you pulse running", () => {
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../styles.css"), "utf8");
    const rule = css.slice(css.indexOf("html[data-orbit-idle]"));
    expect(rule).toContain(".mascot-avatar .mascot-idle");
    expect(rule).toContain(".mascot-avatar .mascot-blink");
    expect(rule).toContain(".orbit-mark-rings");
    expect(rule).toContain(".orbit-ring-spin");
    expect(rule).toContain(".thinking-sheen");
    expect(rule).toContain(".animate-spin");
    expect(readFileSync(join(src, "components/RainbowRing.css"), "utf8")).toContain("[data-orbit-rainbow] > span");
    expect(rule).toContain("animation-play-state: paused");
    expect(rule.slice(0, rule.indexOf("}"))).toContain("animation-play-state: paused !important");
    expect(rule).not.toContain("needs-you-pulse");
    expect(rule).not.toContain("arrival-glow");
    expect(rule).not.toContain("unread-ring");
    expect(rule).not.toContain("term-blink");
    expect(rule).not.toContain("maus-working");
  });

  it("pauses every endless CSS animation in the background", () => {
    const sheets = readdirSync(src, { recursive: true, encoding: "utf8" })
      .filter((path) => path.endsWith(".css"))
      .map((path) => ({ path: path.replace(/\\/g, "/"), rules: cssRules(readFileSync(join(src, path), "utf8")) }));
    const idle = sheets
      .flatMap((sheet) => sheet.rules)
      .filter((rule) => rule.selector.includes("html[data-orbit-idle]") && /animation-play-state:\s*paused/.test(rule.body))
      .map((rule) => flat(rule.selector))
      .join(", ");
    const listed = (selector: string) => new RegExp(`(^|[^\\w-])${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(idle);
    const seen = new Set<string>();
    const running: string[] = [];
    for (const { path, rules } of sheets) {
      for (const { selector, body } of rules) {
        for (const declaration of body.split(";")) {
          const [property, value = ""] = declaration.split(/:(.*)/s).map((part) => part.trim());
          const loops = property === "animation"
            ? topLevel(value).filter((part) => /\binfinite\b/.test(part) && !/\bpaused\b/.test(part)).map((part) => part.split(/\s+/).find((word) => /^[a-z][\w-]*$/.test(word) && !/^(infinite|linear|ease(-in|-out|-in-out)?|step-(start|end)|both|forwards|backwards|alternate|normal|reverse)$/.test(word)) ?? part)
            : property === "animation-play-state" && value === "running" ? ["play-state running"] : [];
          for (const name of loops) {
            seen.add(name);
            if (BACKGROUND_LOOPS.has(name)) continue;
            for (const each of topLevel(selector).map(flat)) {
              const last = each.split(/ (?:[>+~] )?/).at(-1) ?? each;
              if (!listed(each) && !(last.includes(".") && listed(last))) running.push(`${path}: ${each} (${name})`);
            }
          }
        }
      }
    }
    expect(running, "Endless animation runs while Wink is in the background: add it to the html[data-orbit-idle] pause list in src/styles.css").toEqual([]);
    expect([...BACKGROUND_LOOPS].filter((name) => !seen.has(name)), "Allowed background loop no longer exists: drop it from BACKGROUND_LOOPS").toEqual([]);
  });

  it("computes worker and Verify loops as paused only while idle", () => {
    const css = readFileSync(join(src, "styles.css"), "utf8");
    const start = css.indexOf("html[data-orbit-idle] .show-workers");
    const style = document.head.appendChild(document.createElement("style"));
    style.textContent = [css.slice(start, css.indexOf("}", start) + 1), ...["PaneTray", "VerifyCard", "VerifyDoc"].map((name) => readFileSync(join(src, `components/${name}.css`), "utf8"))].join("\n");
    const states = () => {
      const host = document.body.appendChild(document.createElement("div"));
      host.innerHTML = `
        <div class="show-workers"><span data-tag-fit="a" data-worker-state="working"><span data-worker-mark><i></i></span></span></div>
        <ol class="verify-card-plan"><li data-state="running"><span class="verify-card-dots"></span></li></ol>
        <ul class="verify-doc-kinds"><li data-state="running"><i></i></li></ul>
      `;
      const paused = [...host.querySelectorAll("[data-worker-mark] > i, .verify-card-dots, .verify-doc-kinds i")].map((node) => getComputedStyle(node).animationPlayState);
      host.remove();
      return paused;
    };
    try {
      expect(states()).toEqual(["", "", ""]);
      root.setAttribute("data-orbit-idle", "blur");
      expect(states()).toEqual(["paused", "paused", "paused"]);
    } finally {
      style.remove();
    }
  });

  it("pauses the theme colors ring with the rainbow, changing only its colors", () => {
    const css = readFileSync(join(src, "components/RainbowRing.css"), "utf8");
    const ring = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../components/RainbowRing.tsx"), "utf8");
    expect(ring).toContain('data-orbit-rainbow={theme ? "theme" : ""}');
    const start = css.indexOf('[data-orbit-rainbow="theme"] > span {');
    expect(start).toBeGreaterThan(-1);
    const theme = css.slice(start, css.indexOf("}", start));
    expect(theme).toContain("var(--color-accent)");
    expect(theme).not.toContain("animation");
    expect(css).toContain("html[data-orbit-idle] [data-orbit-composer-frame]:focus-within > [data-orbit-rainbow] > span,");
    expect(css).toContain('html[data-orbit-idle] [role="radiogroup"]:focus-within > [data-segmented-thumb] > [data-orbit-rainbow] > span {');
  });

  it("keeps every indicator ring paused while blurred and visible", () => {
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../styles.css"), "utf8");
    expect(css).not.toContain('html[data-orbit-idle="blur"]');
    const rule = css.slice(css.indexOf("html[data-orbit-idle] :is("));
    const selector = rule.slice(0, rule.indexOf("{")).replace(/\s+/g, " ").replace(/\( | \)/g, (m) => m.trim());
    const host = document.body.appendChild(document.createElement("div"));
    host.innerHTML = `
      <div data-turn-mascot class="turn-mascot-in">
        <span class="orbit-ring orbit-ring-halo"><span id="halo" class="orbit-ring-spin"></span></span>
        <span class="orbit-ring"><span id="sharp" class="orbit-ring-spin"></span></span>
      </div>
      <div data-turn-mascot class="turn-mascot-docked turn-mascot-in">
        <span class="orbit-ring orbit-ring--hole"><span id="docked" class="orbit-ring-spin"></span></span>
      </div>
    `;
    try {
      root.setAttribute("data-orbit-idle", "blur");
      expect([...document.querySelectorAll(selector)].map((node) => node.id)).toEqual(["halo", "sharp", "docked"]);
      root.removeAttribute("data-orbit-idle");
      expect(document.querySelectorAll(selector)).toHaveLength(0);
    } finally {
      host.remove();
    }
  });

  it("hides turn rings, Forum rings and running indicators only while idle", () => {
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../styles.css"), "utf8");
    const start = css.indexOf("html[data-orbit-idle] [data-turn-mascot] .orbit-ring");
    expect(start).toBeGreaterThan(-1);
    const selector = css.slice(start, css.indexOf("{", start)).trim();
    expect(css.slice(start, css.indexOf("}", start))).toContain("visibility: hidden");
    const host = document.body.appendChild(document.createElement("div"));
    host.innerHTML = `
      <div data-turn-mascot><span id="turn" class="orbit-ring"></span><span id="timer">(42s)</span></div>
      <div><span id="step" data-idle-hide class="animate-spin"></span><span id="separator" data-idle-hide> ·</span></div>
      <main data-board-view><span id="forum" class="orbit-ring"></span></main>
      <div><span id="finished"> ·</span></div>
      <div><span id="sidebar" class="orbit-ring"></span></div>
      <button><span id="button" class="animate-spin"></span></button>
    `;
    try {
      root.setAttribute("data-orbit-idle", "blur");
      expect([...document.querySelectorAll(selector)].map((node) => node.id)).toEqual(["turn", "step", "separator", "forum"]);
      root.removeAttribute("data-orbit-idle");
      expect(document.querySelectorAll(selector)).toHaveLength(0);
    } finally {
      host.remove();
    }
  });
});
