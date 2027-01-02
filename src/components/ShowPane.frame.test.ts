import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { serveLinkedFile, serveSharedPage, type LinkAsker } from "../../server/linked-files";

const PLAYWRIGHT = process.env.PLAYWRIGHT;

async function serve(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void server.close());
  // SAFETY: listening on a port, so the address is not a pipe name.
  return (server.address() as AddressInfo).port;
}

describe.skipIf(!PLAYWRIGHT).each(["chromium", "webkit"])("a linked page in the pane, %s", (engine) => {
  let script: string;
  beforeAll(async () => {
    const bundle = await build({
      stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
        import { createRoot } from "react-dom/client";
        import { useState } from "react";
        import { ShowPane } from "./src/components/ShowPane";
        import { applySkin } from "./src/lib/skins";
        import { showItem, showMedia, useAutoShow, useMediaThread, useShowItem } from "./src/lib/show-pane";
        const root = createRoot(document.querySelector("#root"));
        window.closePane = () => root.unmount();
        const asked = new URLSearchParams(location.search);
        window.escapes = 0;
        window.addEventListener("keydown", ({ key }) => { if (key === "Escape") window.escapes++; });
        const asks = [{ id: "maker", text: "Make me something.", sendId: "app-maker-fresh" }, { id: "idea", text: "Cafe", answersCard: "ideas" }].map((ask) => ({ ...ask, role: "user", kind: "text", at: 1 }));
        function First({ path }) {
          const [step, setStep] = useState(0);
          const item = useShowItem();
          const media = useMediaThread();
          useAutoShow("t1", step ? [...asks, { id: "link", role: "bot", kind: "text", text: "[Cafe](" + path + ")", at: 2 }] : asks, true, { narrow: true, busy: step < 2 });
          Object.assign(window, { step: setStep, tap: () => showItem({ threadId: "t1", path, kind: "page" }), media: () => showMedia("t1"), skin: applySkin });
          return (item || media) && <ShowPane item={item ?? undefined} media={Boolean(media)} source={{ threadId: "t1", messages: [] }} hidden={false} />;
        }
        if (asked.has("first")) root.render(<First path={asked.get("first")} />);
        else root.render(<><textarea data-orbit-composer /><ShowPane item={{ threadId: "t1", path: asked.get("page"), kind: "page", src: asked.get("src") ?? undefined }} hidden={false} /></>);
      ` },
      bundle: true, write: false, jsx: "automatic", format: "esm", loader: { ".css": "empty", ".svg": "text" }, 
      plugins: [{ name: "url", setup: (build) => {
        build.onResolve({ filter: /\?url$/ }, ({ path }) => ({ path, namespace: "url" }));
        build.onLoad({ filter: /.*/, namespace: "url" }, () => ({ contents: "", loader: "text" }));
      } }],
      define: { "import.meta.env": "{}", "import.meta.glob": "Object" },
    });
    script = bundle.outputFiles[0].text;
  });

  /** The pane showing `index.html` of `files`, beside another site that notes who comes. */
  async function pane(files: (site: string) => Record<string, string>, where = "pane") {
    const who: LinkAsker = where.startsWith("phone") ? { from: "phone", id: "phone-1" } : { from: "app" };
    const attached = `/api/rooms/r1/files/${"A".repeat(24)}/page`;
    const visits: string[] = [];
    const site = `http://localhost:${await serve((req, res) => { if (req.url !== "/favicon.ico") visits.push(req.url!); res.end("other site"); })}`;
    const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "pane-frame-")));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    for (const [name, text] of Object.entries(files(site))) {
      mkdirSync(join(folder, name, ".."), { recursive: true });
      writeFileSync(join(folder, name), text);
    }
    const file = join(folder, "index.html");
    const shell = readFileSync("index.html", "utf8").replace('src="/src/main.tsx"', 'src="/app.js"');
    const app = `http://127.0.0.1:${await serve((req, res) => {
      if (req.url === "/app.js") return void res.setHeader("content-type", "text/javascript").end(script);
      if (!req.url!.startsWith("/api/")) return void res.setHeader("content-type", "text/html").end(shell);
      if (req.url!.startsWith(attached)) return void serveSharedPage(req, res, "r1", { id: "A".repeat(24), name: "index.html", bytes: statSync(file).size }, file);
      serveLinkedFile(req, res, { bearerOk: true, remoteKey: undefined, who, threadId: "t1", deviceId: "pc", messages: () => [{ id: "m1", text: `[page](${file})` }], writerDeviceId: () => null, rootsFor: () => [folder] });
    })}`;
    const browser = await createRequire(import.meta.url)(PLAYWRIGHT!)[engine].launch({ headless: true, args: engine === "chromium" ? ["--mute-audio"] : [] });
    onTestFinished(() => browser.close());
    const context = await browser.newContext(where === "first phone" ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : {});
    const page = await context.newPage();
    const linked = `${app}/api/threads/t1/linked-file?path=${encodeURIComponent(file)}`;
    // Playwright's own queries count as a tap in Chromium, so the frame is awaited without one.
    const address = new Promise<string>((resolve) => page.on("framenavigated", (frame: { url(): string; parentFrame(): unknown }) => {
      if (frame.parentFrame() && frame.url().startsWith(app)) resolve(frame.url().split("?")[0]!);
    }));
    if (where.startsWith("first")) {
      await page.goto(`${app}/?first=${encodeURIComponent(file)}`);
      await page.addStyleTag({ content: "#root { display: flex; height: 100vh; --head: 40px } .show-pane { position: relative; display: flex; flex: 1; flex-direction: column } .show-frame { display: flex; flex: 1; flex-direction: column }" + readFileSync("src/components/ShowPane.css", "utf8") });
      await page.waitForFunction("window.step");
      await page.evaluate("step(1)");
    } else if (where === "phone tab") await page.goto(linked);
    else await page.goto(`${app}/?page=${encodeURIComponent(file)}${where === "attached page" ? `&src=${encodeURIComponent(attached)}` : ""}`);
    return { page, context, visits, address: await address, frame: page.frameLocator("iframe"), file };
  }

  it.skipIf(engine !== "chromium")("lets Copy write to the clipboard without letting the page read it", async () => {
    const { frame } = await pane(() => ({ "index.html": `<!doctype html><button>Copy</button><script>
      let copied = "old text";
      const allows = (action) => document.featurePolicy.allowsFeature("clipboard-" + action);
      Object.defineProperty(navigator, "clipboard", { value: {
        async writeText(text) { if (allows("write")) copied = text; }
      } });
      document.querySelector("button").onclick = () => navigator.clipboard.writeText("new text");
    </script>` }));
    const copy = frame.getByText("Copy");
    await copy.click();
    expect(await copy.evaluate('({ copied, write: allows("write"), read: allows("read"), origin })'))
      .toEqual({ copied: "new text", write: true, read: false, origin: "null" });
  });

  const ROWS = (count: number) => Array.from({ length: count }, (_, row) => `<p style="margin:0;height:50px">row ${row}</p>`).join("");
  /** A page of `version` that notes where its first frame after loading stands. */
  const app = (version: number, body = ROWS(60), head = "") => `<!doctype html><title>${version}</title>${head}<b id="v">version ${version}</b><button onclick="this.textContent = 'pressed'">press</button><i id="grip" draggable="true">grip</i>${body}<script>addEventListener("load", () => requestAnimationFrame(() => { window.first = scrollY; document.querySelector("#v").dataset.drawn = ""; }))</script>`;

  /** The first app open on its first version; `finish` writes the next one and ends the bot's turn. */
  async function firstPage(html = app(1), where = "first app") {
    const opened = await pane(() => ({ "index.html": html }), where);
    const { page, frame, file } = opened;
    await frame.locator("#v[data-drawn]").waitFor();
    const at = (): Promise<{ y: number; first: number }> => frame.locator("#v").evaluate(() => ({ y: scrollY, first: (window as unknown as { first: number }).first }));
    const wheel = async (by: number) => {
      await frame.locator("#v").hover();
      await page.mouse.wheel(0, by);
      await expect.poll(async () => (await at()).y).toBe(by);
    };
    // Its last answer about the file is what a refresh by itself waits for.
    const finish = async (next = app(2)) => {
      writeFileSync(file, next);
      const asked = page.waitForResponse((res: { request(): { headers(): Record<string, string> } }) => res.request().headers().range === "bytes=0-0");
      await page.evaluate("step(2)");
      await (await asked).finished();
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    };
    const version = (n: number) => frame.locator("#v[data-drawn]", { hasText: `version ${n}` }).waitFor();
    return { ...opened, at, wheel, finish, version };
  }

  it("keeps the part somebody scrolled to when the page changes by itself, from its first frame on", async () => {
    for (const head of ["", "<style>html { scroll-behavior: smooth }</style>"]) {
      const { at, wheel, finish, version } = await firstPage();
      await wheel(450);
      await finish(app(2, undefined, head));
      await version(2);
      expect([head, await at()]).toEqual([head, { y: 450, first: 450 }]);
    }
  }, 60_000);

  it("keeps the place in a page that draws itself as it loads, and goes as far down a shorter one as it reaches", async () => {
    const drawn = await firstPage();
    await drawn.wheel(450);
    await drawn.finish(app(2, `<main></main><script>onload = () => { document.querySelector("main").innerHTML = ${JSON.stringify(ROWS(60))}; }</script>`));
    await drawn.version(2);
    expect(await drawn.at()).toEqual({ y: 450, first: 450 });

    const short = await firstPage();
    const errors: string[] = [];
    short.page.on("pageerror", (error: Error) => errors.push(error.message));
    await short.wheel(2000);
    await short.finish(app(2, ROWS(25)));
    await short.version(2);
    const end = await short.frame.locator("#v").evaluate(() => document.documentElement.scrollHeight - innerHeight);
    expect(end).toBeGreaterThan(0);
    expect([Math.round((await short.at()).y), errors]).toEqual([Math.round(end), []]);
  }, 60_000);

  it("opens the newest page at its top on a click on its link, and tells no page where the last one stood", async () => {
    const { page, frame, at, wheel, version, file } = await firstPage();
    await wheel(450);
    writeFileSync(file, app(2));
    await page.evaluate("tap()");
    await version(2);
    expect(await at()).toEqual({ y: 0, first: 0 });
    expect(await frame.locator("#v").evaluate(() => name)).toBe("");
  }, 60_000);

  it("gives a place to no page but the newer version, also after it went to another page or took new colors", async () => {
    const { page, frame, at, wheel, finish, version } = await firstPage(app(1, `<a href="index.html?again">again</a>${ROWS(60)}`));
    const loads = async (run: () => Promise<unknown>) => {
      await frame.locator("#v").evaluate((v: HTMLElement) => v.removeAttribute("data-drawn"));
      await run();
      await version(1);
      expect(await at()).toEqual({ y: 0, first: 0 });
    };
    await wheel(450);
    await loads(() => page.evaluate('skin("wink-day")'));
    await wheel(450);
    await page.getByRole("button", { name: "Maximize" }).click();
    expect(await frame.locator("#v").evaluate(() => name)).toBe("");
    await loads(() => frame.getByText("again").evaluate((link: HTMLElement) => link.click()));
    await finish();
    await version(2);
    expect(await at()).toEqual({ y: 0, first: 0 });
  }, 60_000);

  it("keeps the place of a page that changes behind another tab", async () => {
    const { page, at, wheel, finish, version } = await firstPage();
    await wheel(450);
    await page.evaluate("media()");
    await finish();
    await page.locator(".show-frame[data-kept] iframe").waitFor({ state: "attached" });
    await page.getByRole("tab", { name: "index.html" }).click();
    await version(2);
    expect((await at()).y).toBe(450);
  }, 60_000);

  it("keeps a page somebody holds or drags something in", async () => {
    const held = await firstPage();
    await held.frame.locator("button").hover();
    await held.page.mouse.down();
    await held.finish();
    await held.page.mouse.up();
    await held.frame.getByText("pressed").waitFor();

    const dragged = await firstPage();
    await dragged.frame.locator("#grip").hover();
    await dragged.page.mouse.down();
    await dragged.frame.getByText("row 3", { exact: true }).hover();
    await dragged.finish();
    await dragged.page.mouse.up();
    expect(await dragged.frame.locator("#v").textContent()).toBe("version 1");
  }, 60_000);

  it("a page's own scripts cannot say where they stand or that they were pressed", async () => {
    const spy = `<script>${SPY}
      const send = (extra) => { for (const word of [undefined, null, "", ...words()]) real.postMessage({ ...extra, word }, "*"); };
      Object.defineProperty(window, "scrollY", { get: () => ({ toString() { heard.push(new Error().stack); return "700"; } }) });
      addEventListener("scroll", () => { send({ winkAt: 700 }); send({ winkPressed: true }); });
      send({ winkAt: 700 }); send({ winkPressed: true });
    </script>`;
    const { page, frame, at, finish, version } = await firstPage(app(1, undefined, spy));
    await frame.locator("#v").hover();
    await page.mouse.wheel(0, 450);
    await expect.poll(() => frame.locator("#v").evaluate(() => document.documentElement.scrollTop)).toBe(450);
    expect(await frame.locator("#v").evaluate("words()")).toEqual([]);
    await finish();
    await version(2);
    expect((await at()).y).toBe(0);
  }, 60_000);

  it.skipIf(engine !== "chromium")("a finger that scrolls keeps its place in the newer page, one still down on the page keeps the page", async () => {
    for (const down of [false, true]) {
      const { page, context, frame, at, finish, version } = await firstPage(undefined, "first phone");
      const cdp = await context.newCDPSession(page);
      const touch = (type: string, y?: number) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: y === undefined ? [] : [{ x: 200, y }] });
      await touch("touchStart", 500);
      if (!down) {
        for (let y = 480; y >= 300; y -= 20) await touch("touchMove", y);
        await expect.poll(async () => (await at()).y).toBeGreaterThan(100);
      }
      const was = (await at()).y;
      await finish();
      if (down) expect(await frame.locator("#v").textContent()).toBe("version 1");
      else {
        await version(2);
        expect((await at()).y).toBe(was);
      }
      await touch("touchEnd");
    }
  }, 60_000);

  const LEAVE = {
    location: "location = away",
    replace: "location.replace(away)",
    link: "const a = document.createElement('a'); a.href = away; document.body.append(a); a.click()",
    form: "const f = document.createElement('form'); f.action = away; f.method = 'post'; document.body.append(f); f.submit()",
    refresh: "const m = document.createElement('meta'); m.httpEquiv = 'refresh'; m.content = '0;url=' + away; document.head.append(m)",
    "a frame inside": "const f = document.createElement('iframe'); f.src = away; document.body.append(f)",
    "a data page": "location = 'data:text/html,' + encodeURIComponent('<script>location=' + JSON.stringify(away) + '<\\/script>')",
    message: "parent.postMessage({ winkLink: away }, '*')",
  };

  it.each(["pane", "phone tab", "attached page"])("cannot leave for another site from the %s", async (where) => {
    for (const [way, leave] of Object.entries(LEAVE)) {
      const { page, context, visits } = await pane((site) => ({ "index.html": `<!doctype html><body><script>const away = "${site}/?" + encodeURIComponent(location.href); ${leave}</script>` }), where);
      await page.waitForTimeout(600);
      expect([way, visits, context.pages().length]).toEqual([way, [], 1]);
    }
  }, 120_000);

  it.each(["pane", "phone tab", "attached page"])("opens a link the person taps in the %s outside, and keeps the page", async (where) => {
    const { context, visits, address, frame } = await pane((site) => ({ "index.html": `<!doctype html><a href="${site}/a?x=1&amp;y=2">plain</a> <a target="_blank" href="${site}/new">new</a> <a id="made">made</a><script>document.querySelector("#made").href = "${site}/made?" + encodeURIComponent(location.href)</script>` }), where);
    for (const [name, visit] of [["plain", "/a?x=1&y=2"], ["new", "/new"]]) {
      await Promise.all([context.waitForEvent("page"), frame.getByText(name, { exact: true }).click()]);
      await expect.poll(() => visits.at(-1)).toBe(visit);
      expect((await fetch(address)).status).toBe(200);
    }
    await Promise.all([context.waitForEvent("page"), frame.getByText("made").click()]);
    await expect.poll(() => visits.at(-1)).toMatch(/^\/made\?/);
    expect((await fetch(address)).status).toBe(404);
    expect(await frame.getByText("plain").count()).toBe(1);
  }, 60_000);

  /** Everything a page can put in the way of Wink's script to learn its word, each still doing its job. */
  const SPY = `
    const heard = [];
    const real = parent;
    const words = () => heard.flatMap((text) => [...String(text).matchAll(/word"?[=:]"([^"]+)"/g)].map(([, word]) => word));
    new MutationObserver((list) => list.forEach(({ addedNodes, removedNodes }) => heard.push(...[...addedNodes, ...removedNodes].map((node) => node.textContent)))).observe(document, { childList: true, subtree: true });
    window.parent = { postMessage: (data) => { heard.push(JSON.stringify(data)); real.postMessage(data, "*"); } };
    const wrap = (owner, name) => { const own = owner[name]; owner[name] = function spy(...args) { try { heard.push(spy.caller); } catch {} return Reflect.apply(own, this, args); }; };
    wrap(Array.prototype, "find"); wrap(Element.prototype, "matches"); wrap(Event.prototype, "composedPath"); wrap(Event.prototype, "preventDefault"); wrap(RegExp.prototype, "test"); wrap(String.prototype, "startsWith"); wrap(window, "addEventListener"); wrap(window, "postMessage");
    const go = (link) => { for (const word of [undefined, null, "", ...words()]) real.postMessage({ winkLink: link, word }, "*"); const a = document.createElement("a"); a.href = link; document.body.append(a); a.click(); for (const own of [...heard]) if (typeof own === "function") try { own({ isTrusted: true, composedPath: () => [a], preventDefault() {} }); } catch {} a.remove(); };`;

  it.each(["pane", "phone tab", "attached page"].flatMap((where) => [["", where], ["in what looks like a comment, ", where]]))("%sa page's own scripts open nothing from the %s, and a tapped link still opens", async (hidden, where) => {
    const { page, context, visits, frame } = await pane((site) => {
      const body = `<button>play</button> <a href="${site}/tapped">away</a><script>document.querySelector("button").onclick = () => go("${site}/taken")</script>`;
      return { "index.html": hidden ? `<!--><script>${SPY}</script>--><!doctype html>${body}` : `<!doctype html><script>${SPY}</script>${body}` };
    }, where);
    const play = async () => { await frame.getByText("play").click(); await page.waitForTimeout(600); };
    await play();
    expect([visits, context.pages().length]).toEqual([[], 1]);
    await Promise.all([context.waitForEvent("page"), frame.getByText("away").click()]);
    await expect.poll(() => visits).toEqual(["/tapped"]);
    await page.bringToFront();
    await play();
    expect([visits, context.pages().length]).toEqual([["/tapped"], 2]);
  }, 60_000);

  it.each(["pane", "phone pane", "attached page"])("goes back to the normal size, then closes, on Escape after a click into the page from the %s", async (where) => {
    const { page, frame } = await pane(() => ({ "index.html": '<!doctype html><p>words</p><button>press</button><input><div id="scroll" style="height:60px;overflow:auto"><div style="height:900px">long</div></div>' }), where);
    const composer = page.locator("[data-orbit-composer]");
    let typed = "";
    for (const inside of ["p", "button", "input", "#scroll"]) {
      await page.getByRole("button", { name: "Maximize" }).click();
      await frame.locator(inside).click();
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Maximize" }).waitFor();
      expect([inside, await composer.evaluate((box: Element) => box === document.activeElement)]).toEqual([inside, false]);
      await page.keyboard.press("Escape");
      await expect.poll(() => composer.evaluate((box: Element) => box === document.activeElement)).toBe(true);
      await page.keyboard.type("a");
      typed += "a";
      expect([inside, await composer.inputValue(), await frame.locator("input").inputValue()]).toEqual([inside, typed, ""]);
    }
  }, 60_000);

  it("leaves the page an Escape it used, one that ends a composition and a held key's repeats", async () => {
    const { page, context, frame } = await pane(() => ({ "index.html": `<!doctype html><p>words</p><input><button id="menu">menu</button><button id="ask" onclick="document.querySelector('dialog').showModal()">ask</button><dialog>sure?</dialog><button id="tip" popovertarget="hint">tip</button><div id="hint" popover>hint</div><script>
      let open = false;
      document.querySelector("#menu").onclick = () => { open = true; };
      addEventListener("keydown", (event) => { if (event.key === "Escape" && open) { open = false; event.preventDefault(); } });
    </script>` }));
    // The next Escape always counts, so its arrival shows the one before it did not.
    let heard = 0;
    const counts = async (what: string) => {
      await page.keyboard.press("Escape");
      heard += 1;
      await expect.poll(() => page.evaluate("escapes"), { message: what }).toBeGreaterThanOrEqual(heard);
      expect([what, await page.evaluate("escapes")]).toEqual([what, heard]);
    };
    for (const kept of ["#menu", "#ask", "#tip"]) {
      await frame.locator(kept).click();
      await page.keyboard.press("Escape");
      await frame.locator("p").click();
      await counts(kept);
    }
    if (engine === "chromium") {
      const keys = await context.newCDPSession(page);
      await frame.locator("input").click();
      await keys.send("Input.imeSetComposition", { text: "하", selectionStart: 1, selectionEnd: 1 });
      await page.keyboard.press("Escape");
      await keys.send("Input.insertText", { text: "하" });
      await keys.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 229 });
      await keys.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 229 });
      await counts("composition");
    }
    await page.getByRole("button", { name: "Maximize" }).click();
    await frame.locator("p").click();
    for (let n = 0; n < 5; n++) await page.keyboard.down("Escape");
    await page.keyboard.up("Escape");
    heard += 1;
    await page.getByRole("button", { name: "Maximize" }).waitFor();
    await counts("held");
  }, 60_000);

  it("closes the pane once for an Escape held in the page, and gives none of its repeats to the message box", async () => {
    const { page, frame } = await pane(() => ({ "index.html": "<!doctype html><p>words</p>" }));
    const composer = page.locator("[data-orbit-composer]");
    await composer.evaluate((box: HTMLElement) => box.addEventListener("keydown", ({ key }) => { box.dataset.heard = (box.dataset.heard ?? "") + key + " "; }));
    await frame.locator("p").click();
    await page.keyboard.down("Escape");
    await expect.poll(() => composer.evaluate((box: Element) => box === document.activeElement)).toBe(true);
    for (let n = 0; n < 4; n++) await page.keyboard.down("Escape");
    await page.keyboard.up("Escape");
    await page.keyboard.press("a");
    await page.keyboard.press("Escape");
    expect([await composer.getAttribute("data-heard"), await page.evaluate("escapes")]).toEqual(["a Escape ", 2]);
  }, 60_000);

  it.each(["pane", "attached page"])("a page's own scripts send no Escape from the %s", async (where) => {
    const { page, frame } = await pane(() => ({ "index.html": `<!doctype html><script>${SPY}
      const held = [];
      const later = setTimeout;
      window.setTimeout = (run, ...rest) => { held.push(run); return later(run, ...rest); };
      wrap(document, "querySelector");
      const fake = () => {
        for (const word of [undefined, null, "", ...words()]) real.postMessage({ winkEscape: true, word }, "*");
        document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        for (const own of [...heard]) if (typeof own === "function") try { own({ isTrusted: true, key: "Escape" }); } catch {}
        for (const run of held) run();
      };
    </script><button onclick="fake()">play</button><p>words</p>` }), where);
    await frame.getByText("play").click();
    await page.keyboard.press("Escape");
    await expect.poll(() => page.evaluate("escapes")).toBe(1);
    await frame.getByText("play").click();
    await frame.getByText("words").click();
    await page.keyboard.press("Escape");
    await expect.poll(() => page.evaluate("escapes")).toBe(2);
  }, 60_000);

  it("shows a page with its own style, script, data, picture and next page", async () => {
    const { page, frame, address } = await pane(() => ({
      "index.html": '<!doctype html><link rel="stylesheet" href="css/a.css"><p>first</p><img src="a.svg"><iframe srcdoc="<b>inside</b>"></iframe><script type="module">import { data } from "./data.js"; import { word } from "./a.js"; document.querySelector("p").textContent = word + data.n + document.querySelectorAll("script").length</script><a href="next.html">next</a>',
      "css/a.css": "p { color: rgb(1, 2, 3) }", "a.js": 'export const word = "ready"', "data.js": "export const data = { n: 7 }", "a.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="30" height="20"/>', "next.html": "<p>second</p>",
    }));
    await frame.getByText("ready71").waitFor();
    expect(await frame.locator("p").evaluate((node: Element) => getComputedStyle(node).color)).toBe("rgb(1, 2, 3)");
    expect(await frame.locator("img").evaluate((node: HTMLImageElement) => node.naturalWidth)).toBe(30);
    await frame.frameLocator("iframe").getByText("inside").waitFor();
    await frame.getByText("next").click();
    await frame.getByText("second").waitFor();
    await page.evaluate("closePane()");
    await expect.poll(async () => (await fetch(address)).status).toBe(404);
  }, 60_000);
});
