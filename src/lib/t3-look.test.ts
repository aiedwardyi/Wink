import { createRequire } from "node:module";
import { build } from "vite";
import { expect, it } from "vitest";
import { isTerminalSkin, OFFERED_SKINS } from "./skins";

// Installed by the browser fixture below.
declare function switchSkin(id: string): void;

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
        import { cardStyles } from "/src/lib/t3-look";
        document.head.appendChild(document.createElement("style")).textContent = css;
        const doc = document.querySelector("iframe").contentDocument;
        doc.head.appendChild(doc.createElement("style")).textContent = frame + menu;
        cardStyles(doc);
        window.switchSkin = id => { applySkin(id); themeScreen(doc); };
      ` : null,
    }],
    build: { write: false, lib: { entry: "look-test", formats: ["iife"], name: "Look" } },
  });
  const { chromium } = createRequire(import.meta.url)(playwright!);
  const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  try {
    const page = await browser.newPage();
    await page.setContent(`<iframe height="400"></iframe>`);
    await page.evaluate(() => {
      document.body.insertAdjacentHTML("afterbegin", `
        <div data-orbit-message="user"><div data-orbit-message-content class="bg-bubble-user text-ink"></div></div>
        <div data-orbit-message="bot"><div data-orbit-message-content class="bg-card text-ink"></div></div>
        <div data-orbit-composer-frame class="bg-raised"></div>`);
      const doc = document.querySelector("iframe")!.contentDocument!;
      doc.body.innerHTML = `<div id="root" data-wink-inner>
        <div data-message-role="user"><div>New session</div>
          <div style="container-type:inline-size;display:flex;flex-direction:column"><div data-user-message-bubble><div class="chat-markdown"><p>Question</p></div></div></div></div>
        <div data-message-role="assistant"><div><div data-assistant-citation-source><div class="chat-markdown"><p>Reply</p>
          <div class="chat-markdown-codeblock">
            <pre class="diffs"><code><span class="line"><span style="color:#636363">;</span></span></code></pre>
          </div>
        </div></div></div></div>
        <div data-slot="composer-shell"><div data-chat-composer-main-surface data-orbit-composer-frame>
          <div style="padding:8px 12px"><button data-chat-composer-transition-prompt>Message</button></div>
          <div data-chat-composer-body>
            <div class="grid"><div data-testid="composer-editor">Draft</div><div class="text-placeholder">Placeholder</div></div>
        </div></div></div>
      </div>`;
    });
    const output = [result].flat()[0];
    if (!("output" in output)) throw Error("Expected a single browser bundle");
    await page.addScriptTag({ content: output.output.find(item => item.type === "chunk")!.code });
    const cardStyles = await page.evaluate(() => {
      const doc = document.querySelector("iframe")!.contentDocument!;
      return doc.querySelector("style[data-card-styles]")?.textContent;
    });
    expect(cardStyles).toContain(".bg-inset");
    expect(cardStyles).toContain("attr(data-choice-number)");
    expect(cardStyles).toContain(".focus-visible\\:ring-2");
    expect(cardStyles).not.toContain("@property");
    expect(cardStyles).not.toContain(".grid-rows-");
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
      const sample = document.createElement("div");
      sample.innerHTML = '<div data-wink-card><div class="flex flex-col rounded-xl bg-control"><div class="mt-1.5 rounded-lg border-t bg-panel"></div></div></div>';
      document.body.append(sample);
      const timeline = doc.createElement("div");
      timeline.className = "messages-timeline-scroll";
      // The empty frame has no base stylesheet to supply the page's default border style.
      timeline.style.setProperty("--tw-border-style", "solid");
      timeline.innerHTML = sample.innerHTML;
      doc.body.append(timeline);
      for (const { id, terminal } of skins) {
        switchSkin(id);
        for (const selector of ["[data-wink-card] > div", "[data-wink-card] > div > div"]) {
          const saved = getComputedStyle(sample.querySelector(selector)!);
          const card = getComputedStyle(timeline.querySelector(selector)!);
          for (const prop of ["flex-direction", "margin-top", "background-color", "border-radius", "border-top-width", "font-size"]) {
            if (card.getPropertyValue(prop) !== saved.getPropertyValue(prop)) errors.push(id + " card " + selector + " " + prop);
          }
        }
        // The embedded page clears its root font overrides on startup.
        doc.documentElement.style.removeProperty("--font-sans");
        doc.documentElement.style.removeProperty("--font-mono");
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
        const wrapper = bubble.parentElement!;
        if (wrapper.previousElementSibling!.clientWidth !== wrapper.clientWidth) errors.push(id + " misaligned session divider");
        if (id === "precision") {
          const face = "Atkinson Hyperlegible Next";
          if (!getComputedStyle(bubble).fontFamily.includes(face) || !Array.from(doc.fonts).some(f => f.family.includes(face))) {
            errors.push("missing Inkwell font");
          }
        }
        if (id === "messenger" && getComputedStyle(bubble).borderBottomRightRadius !== "4px") errors.push("missing Messenger tail");
        if (terminal) {
          if (getComputedStyle(bubble).fontFamily !== getComputedStyle(document.body).fontFamily) errors.push(id + " lost terminal font");
          const shell = getComputedStyle(targets[2].parentElement!);
          if (shell.backgroundColor !== getComputedStyle(document.body).backgroundColor) errors.push(id + " see-through editor");
          const prompt = id === "paper-tape" ? '"$"' : '">"';
          if (getComputedStyle(bubble, "::before").content !== prompt ||
              getComputedStyle(targets[2], "::after").content !== prompt) errors.push(id + " missing prompt");
          const compact = targets[2];
          const mark = getComputedStyle(compact, "::after");
          const hint = doc.createRange();
          hint.selectNodeContents(compact.querySelector("button")!);
          const end = compact.getBoundingClientRect().left + parseFloat(mark.left) + parseFloat(mark.width);
          if (hint.getBoundingClientRect().left < end) errors.push(id + " prompt overlaps the phone hint");
        }
      }
      return errors;
    }, OFFERED_SKINS.map(({ id }) => ({ id, terminal: isTerminalSkin(id) })));
    expect(failures).toEqual([]);
    const clockVisible = await page.evaluate(() => {
      switchSkin("logfile");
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
    const divider = await page.evaluate(() => {
      switchSkin("astra");
      const doc = document.querySelector("iframe")!.contentDocument!;
      const row = doc.querySelector('[data-message-role="user"]')!;
      const rule = '<span class="h-px" style="flex:1"></span>';
      row.firstElementChild!.outerHTML = `<div style="display:flex">${rule}First → Second${rule}</div>`;
      const widths = [...row.querySelectorAll(".h-px, [data-user-message-bubble]")].map(el => el.getBoundingClientRect().width);
      return [...widths, row.firstElementChild!.getBoundingClientRect().width, row.getBoundingClientRect().width];
    });
    expect(divider[0]).toBeGreaterThan(0);
    expect(divider[1]).toBeCloseTo(divider[0], 0);
    expect(divider[2]).toBeGreaterThan(60);
    expect(divider[3]).toBeCloseTo(divider[4], 0);
    const pictures = await page.evaluate(async () => {
      const frame = document.querySelector("iframe")!;
      const doc = frame.contentDocument!;
      doc.body.innerHTML = `<div data-timeline-row-kind="sent-message"><div data-assistant-citation-source>
        <div class="chat-markdown" style="width:100%"><p><img style="max-width:min(100%,30rem);max-height:30rem"></p></div>
      </div></div>`;
      const image = doc.querySelector("img")!;
      image.src = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1000"></svg>';
      await image.decode();
      const body = doc.querySelector<HTMLElement>(".chat-markdown")!;
      const bubble = body.parentElement!;
      const errors: string[] = [];
      for (const skin of ["astra", "astra-dark"]) {
        switchSkin(skin);
        for (const width of [920, 390]) {
          frame.width = String(width);
          for (const caption of ["", "Preview", "Long caption ".repeat(12)]) {
            body.querySelector("p + p")?.remove();
            if (caption) body.appendChild(doc.createElement("p")).textContent = caption;
            const style = getComputedStyle(bubble);
            const inner = bubble.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
            if (inner !== image.clientWidth || (width === 920 ? inner !== 480 : inner < 300) || doc.body.scrollWidth > width) {
              errors.push(`${skin} ${width} caption length ${caption.length}: ${inner} vs ${image.clientWidth}`);
            }
          }
        }
      }
      return errors;
    });
    expect(pictures).toEqual([]);
  } finally {
    await browser.close();
  }
}, 60000);
