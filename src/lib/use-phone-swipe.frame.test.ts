import { createRequire } from "node:module";
import { build } from "esbuild";
import { expect, it } from "vitest";

const playwright = process.env.PLAYWRIGHT;
it.skipIf(!playwright)("pages both ways over phone messages and leaves scrolling and controls inside the chat", async () => {
  const script = await build({
    write: false, bundle: true, loader: { ".css": "text" }, define: { "import.meta.env.DEV": "false" },
    stdin: { resolveDir: process.cwd(), loader: "jsx", contents: `
      import React, { useState } from "react";
      import { createRoot } from "react-dom/client";
      import { usePhoneSwipe } from "./src/lib/use-phone-swipe";
      import { stayInThread } from "./src/lib/t3-screen";
      function Chats() {
        const [id, select] = useState("b");
        const stage = usePhoneSwipe(id, true, select, undefined, () => ["a", "b", "c"], () => {});
        return <main ref={stage}><header style={{height: 60}}>{id}</header>
          <iframe srcDoc="<body></body>" data-t3-screen={id} width="390" height="720" style={{border: 0}} onLoad={event => {
            const doc = event.target.contentDocument;
            doc.body.style.margin = "0";
            doc.body.innerHTML = '<div class="messages-timeline-scroll" style="height:650px;overflow:auto">' +
              '<pre style="overflow:auto;margin:0;height:60px"><code>' + 'code '.repeat(80) + '</code></pre>' +
              '<div style="overflow:auto;height:60px"><table style="width:900px"><tr><td>Wide</td></tr></table></div>' +
              '<button style="width:100%;height:60px">Open</button><a href="#" style="display:block;height:60px">Link</a>' +
              '<p data-message-role="assistant">Reply</p>'.repeat(60) + '</div><textarea style="width:95%;height:50px"></textarea>';
            stayInThread(doc, id);
          }} /></main>;
      }
      createRoot(document.body).render(<div style={{overflow: "clip"}}><Chats /></div>);
    ` },
  });
  const { chromium } = createRequire(import.meta.url)(playwright!);
  const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 800 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true });
    const errors: Error[] = [];
    page.on("pageerror", (error: Error) => errors.push(error));
    await page.route("**/*", (route: { fulfill(response: object): Promise<void> }) => route.fulfill({
      contentType: "text/html", body: '<meta name="viewport" content="width=device-width, initial-scale=1"><body style="margin:0">',
    }));
    await page.goto("https://phone.test/");
    await page.addScriptTag({ content: script.outputFiles[0].text });
    const frame = page.frameLocator("iframe");
    const list = frame.locator(".messages-timeline-scroll");
    await list.waitFor();
    const client = await page.context().newCDPSession(page);
    const drag = async (x: number, y: number, endX: number, endY = y, follow = false) => {
      for (let i = 0; i <= 12; i++) {
        await client.send("Input.dispatchTouchEvent", { type: i ? "touchMove" : "touchStart",
          touchPoints: [{ x: x + (endX - x) * i / 12, y: y + (endY - y) * i / 12 }] });
      }
      if (follow) {
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const left = await page.locator("main").evaluate((el: HTMLElement) => el.getBoundingClientRect().left);
        expect.soft(left).toBeCloseTo(endX - x);
      }
      await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => {}))));
      return page.locator("header").textContent();
    };
    expect(await drag(330, 30, 60)).toBe("c");
    expect(await drag(60, 30, 330)).toBe("b");
    expect.soft(await drag(330, 400, 60, 400, true)).toBe("c");
    expect(await drag(60, 400, 330)).toBe("b");
    expect.soft(await drag(60, 400, 330, 400, true)).toBe("a");
    expect(await drag(330, 400, 60)).toBe("b");
    for (const y of [85, 140, 210, 265, 735]) expect(await drag(330, y, 60)).toBe("b");
    for (const selector of ["pre", "div:has(> table)"]) {
      expect(await frame.locator(selector).evaluate((el: HTMLElement) => el.scrollLeft)).toBeGreaterThan(0);
    }
    await frame.locator("p").first().evaluate((el: HTMLElement) => el.ownerDocument.getSelection()!.selectAllChildren(el));
    expect(await drag(330, 400, 60)).toBe("b");
    await list.evaluate((el: HTMLElement) => el.ownerDocument.getSelection()!.removeAllRanges());
    expect(await drag(195, 580, 195, 350)).toBe("b");
    expect(await list.evaluate((el: HTMLElement) => el.scrollTop)).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
});
