import { createRequire } from "node:module";
import { build } from "vite";
import { expect, it } from "vitest";
import { isTerminalSkin, OFFERED_SKINS } from "./skins";

const playwright = process.env.PLAYWRIGHT;
it.skipIf(!playwright)("uses the chat palette and readable message and editor text in every offered skin", async () => {
  // Run the real cascade, including @scope and the optional skin sheets, in Chromium.
  const result = await build({
    logLevel: "error", define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{
      name: "chat-look-test", enforce: "pre",
      resolveId: id => id.endsWith("look-test") ? id : null,
      load: id => id.endsWith("look-test") ? `
        import css from "/src/styles.css?inline";
        import { applySkin } from "/src/lib/skins";
        import { themeScreen } from "/src/lib/t3-screen";
        import frame from "/src/components/T3Screen.css?inline";
        import menu from "/src/components/ChatFrameMenu.css?inline";
        document.head.appendChild(document.createElement("style")).textContent = css;
        const doc = document.querySelector("iframe").contentDocument;
        doc.head.appendChild(doc.createElement("style")).textContent = frame + menu;
        window.switchSkin = id => { applySkin(id); themeScreen(doc); };
      ` : null,
    }],
    build: { write: false, lib: { entry: "look-test", formats: ["iife"], name: "Look" } },
  });
  const { chromium } = createRequire(import.meta.url)(playwright!);
  const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  try {
    const page = await browser.newPage();
    await page.setContent(`<iframe></iframe>`);
    await page.evaluate(() => {
      document.body.insertAdjacentHTML("afterbegin", `
        <div data-orbit-message="user"><div data-orbit-message-content class="bg-bubble-user text-ink"></div></div>
        <div data-orbit-message="bot"><div data-orbit-message-content class="bg-card text-ink"></div></div>
        <div data-orbit-composer-frame class="bg-raised"></div>`);
      const doc = document.querySelector("iframe")!.contentDocument!;
      doc.body.innerHTML = `<div id="root" data-wink-inner>
        <div data-message-role="user"><div style="container-type:inline-size;display:flex;flex-direction:column"><div data-user-message-bubble><div class="chat-markdown"><p>Question</p></div></div></div></div>
        <div data-message-role="assistant"><div><div data-assistant-citation-source><div class="chat-markdown"><p>Reply</p>
          <div class="chat-markdown-codeblock">
            <pre class="diffs"><code><span class="line"><span style="color:#636363">;</span></span></code></pre>
          </div>
        </div></div></div></div>
        <div data-slot="composer-shell"><div data-chat-composer-main-surface data-orbit-composer-frame><div data-chat-composer-body>
          <div class="grid"><div data-testid="composer-editor">Draft</div><div class="text-placeholder">Placeholder</div></div>
        </div></div></div>
      </div>`;
    });
    const output = [result].flat()[0];
    if (!("output" in output)) throw Error("Expected a single browser bundle");
    await page.addScriptTag({ content: output.output.find(item => item.type === "chunk")!.code });
    const failures = await page.evaluate((skins: { id: string; terminal: boolean }[]) => {
      const doc = document.querySelector("iframe")!.contentDocument!;
      const context = document.createElement("canvas").getContext("2d")!;
      function luminance(color: string) {
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        const [r, g, b] = Array.from(context.getImageData(0, 0, 1, 1).data, byte => {
          const c = byte / 255;
          return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
        });
        return .2126 * r + .7152 * g + .0722 * b + .05;
      }
      const errors: string[] = [];
      for (const { id, terminal } of skins) {
        Reflect.get(window, "switchSkin")(id);
        const targets = doc.querySelectorAll("[data-user-message-bubble], [data-assistant-citation-source], [data-chat-composer-main-surface]");
        const original = document.querySelectorAll("[data-orbit-message-content], [data-orbit-composer-frame]");
        for (const [i, surface] of targets.entries()) {
          const expected = getComputedStyle(original[i]);
          const actual = getComputedStyle(surface);
          for (const el of surface.querySelectorAll("p, [data-testid=composer-editor], .text-placeholder, .diffs .line span")) {
            const punctuation = el.matches(".diffs .line span");
            if (punctuation && !doc.documentElement.classList.contains("dark")) continue;
            const layers = [];
            for (let node: Element | null = el; node; node = node.parentElement) layers.unshift(getComputedStyle(node).backgroundColor);
            context.clearRect(0, 0, 1, 1);
            const bg = layers.map(luminance).at(-1)!;
            const color = getComputedStyle(el).color;
            const fg = luminance(color);
            const ratio = Math.max(bg / fg, fg / bg);
            if (punctuation) {
              if (ratio < 4.5) errors.push(id + " code punctuation contrast " + ratio.toFixed(2) + ": " + color);
            } else if (ratio < 4.5 || (!el.matches(".text-placeholder") && color !== expected.color) || actual.backgroundColor !== expected.backgroundColor) {
              errors.push(`${id} ${el.textContent} ${ratio.toFixed(2)}: ${color} on ${actual.backgroundColor}, expected ${expected.color} on ${expected.backgroundColor}`);
            }
          }
        }
        const bubble = doc.querySelector("[data-user-message-bubble]")!;
        if (bubble.clientWidth < 60) errors.push(id + " collapsed the user message");
        if (id === "precision") {
          const face = "Atkinson Hyperlegible Next";
          if (!getComputedStyle(bubble).fontFamily.includes(face) || !Array.from(doc.fonts).some(f => f.family.includes(face))) {
            errors.push("missing Inkwell font");
          }
        }
        if (id === "messenger" && getComputedStyle(bubble).borderBottomRightRadius !== "4px") errors.push("missing Messenger tail");
        if (terminal) {
          const shell = getComputedStyle(targets[2].parentElement!);
          if (shell.backgroundColor !== getComputedStyle(document.body).backgroundColor) errors.push(id + " see-through editor");
          const prompt = id === "paper-tape" ? '"$"' : '">"';
          if (getComputedStyle(bubble, "::before").content !== prompt ||
              getComputedStyle(targets[2], "::after").content !== prompt) errors.push(id + " missing prompt");
        }
      }
      return errors;
    }, OFFERED_SKINS.map(({ id }) => ({ id, terminal: isTerminalSkin(id) })));
    expect(failures).toEqual([]);
    const clockVisible = await page.evaluate(() => {
      Reflect.get(window, "switchSkin")("logfile");
      const doc = document.querySelector("iframe")!.contentDocument!;
      const body = doc.querySelector('[data-message-role="assistant"] > div')!;
      const clock = body.appendChild(doc.createElement("button"));
      clock.className = "tabular-nums";
      clock.textContent = "10:00";
      clock.focus();
      return doc.activeElement === clock && clock.getClientRects().length > 0;
    });
    expect(clockVisible).toBe(true);
    const linkClickable = await page.evaluate(() => {
      const doc = document.querySelector("iframe")!.contentDocument!;
      const body = doc.querySelector('[data-message-role="assistant"] > div')!;
      const line = body.querySelector("p")!;
      line.style.textAlign = "right";
      line.innerHTML = '<a href="/notes">Go</a>';
      body.insertAdjacentHTML("beforeend", "<div data-message-hover-actions><button><svg></svg></button></div>");
      const link = line.querySelector("a")!;
      const rect = link.getBoundingClientRect();
      return doc.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === link;
    });
    expect(linkClickable).toBe(true);
  } finally {
    await browser.close();
  }
}, 60000);
