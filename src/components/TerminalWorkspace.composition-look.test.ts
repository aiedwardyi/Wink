import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";

const require = createRequire(import.meta.url);
const fallbackPlaywright = join(dirname(process.execPath), "node_modules", "playwright");
const PLAYWRIGHT = process.env.PLAYWRIGHT || (existsSync(fallbackPlaywright) ? fallbackPlaywright : undefined);
if (PLAYWRIGHT && !process.env.PLAYWRIGHT_BROWSERS_PATH) {
  const localAppDataMatch = process.execPath.match(/^(.+[/\\]AppData[/\\]Local)[/\\]/i);
  const candidate = localAppDataMatch ? join(localAppDataMatch[1]!, "ms-playwright") : undefined;
  if (candidate && existsSync(candidate)) process.env.PLAYWRIGHT_BROWSERS_PATH = candidate;
}

type SentChunk = { id: string; data: string };
type CdpImeParams = { text: string; selectionStart: number; selectionEnd: number };
type CdpInsertParams = { text: string };
type CdpKeyParams = {
  type: "keyDown" | "keyUp";
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  nativeVirtualKeyCode: number;
  modifiers?: number;
  text?: string;
  unmodifiedText?: string;
  commands?: string[];
};
type CDPSession = {
  send(method: "Input.imeSetComposition", params: CdpImeParams): Promise<void>;
  send(method: "Input.insertText", params: CdpInsertParams): Promise<void>;
  send(method: "Input.dispatchKeyEvent", params: CdpKeyParams): Promise<void>;
  detach(): Promise<void>;
};
type Route = {
  request(): { url(): string; method(): string };
  fulfill(response: { status?: number; contentType?: string; body?: string; json?: unknown }): Promise<void>;
  abort(): Promise<void>;
};
type Page = {
  route(pattern: string, handler: (route: Route) => Promise<void> | void): Promise<void>;
  addInitScript(script: string): Promise<void>;
  goto(url: string): Promise<void>;
  addScriptTag(opts: { content: string; type?: string }): Promise<void>;
  evaluate<R>(fn: () => R | Promise<R>): Promise<R>;
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  locator(selector: string): {
    waitFor(opts?: { state?: string }): Promise<void>;
    click(): Promise<void>;
    count(): Promise<number>;
  };
  mouse: {
    move(x: number, y: number): Promise<void>;
    down(): Promise<void>;
    up(): Promise<void>;
  };
  keyboard: {
    type(text: string): Promise<void>;
    press(key: string): Promise<void>;
    down(key: string): Promise<void>;
    up(key: string): Promise<void>;
  };
  context(): { newCDPSession(page: Page): Promise<CDPSession> };
  close(): Promise<void>;
};
type Browser = {
  newPage(opts?: {
    viewport?: { width: number; height: number };
    hasTouch?: boolean;
    isMobile?: boolean;
    reducedMotion?: "reduce";
    locale?: string;
  }): Promise<Page>;
  close(): Promise<void>;
};

declare global {
  interface Window {
    __sent?: SentChunk[];
    __openedSessions?: string[];
  }
}

const FAKE_CWD = "C:\\wink-tmp\\term-ko-368-look";

const KEYS = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  Tab: { key: "Tab", code: "Tab", keyCode: 9, text: undefined },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37, text: undefined },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39, text: undefined },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8, text: undefined },
  Insert: { key: "Insert", code: "Insert", keyCode: 45, text: undefined },
  c: { key: "c", code: "KeyC", keyCode: 67, text: undefined },
  v: { key: "v", code: "KeyV", keyCode: 86, text: undefined },
  Shift: { key: "Shift", code: "ShiftLeft", keyCode: 16, text: undefined },
  Control: { key: "Control", code: "ControlLeft", keyCode: 17, text: undefined },
  Meta: { key: "Meta", code: "MetaLeft", keyCode: 91, text: undefined },
  HanjaMode: { key: "HanjaMode", code: "Lang2", keyCode: 25, text: undefined },
  Convert: { key: "Convert", code: "Convert", keyCode: 28, text: undefined },
  AudioVolumeUp: { key: "AudioVolumeUp", code: "AudioVolumeUp", keyCode: 175, text: undefined },
} as const;
type KeyName = keyof typeof KEYS;

type OpenOptions = {
  viewport?: { width: number; height: number };
  phone?: boolean;
  pane?: { sessionId: string; label: string } | null;
  clipboardText?: string;
  output?: string;
};

describe.skipIf(!PLAYWRIGHT)("TerminalWorkspace CJK composition in Chromium", () => {
  let script: string;
  let xtermCss: string;
  let browser: Browser;

  beforeAll(async () => {
    xtermCss = readFileSync(require.resolve("@xterm/xterm/css/xterm.css"), "utf8");
    const bundle = await build({
      stdin: {
        resolveDir: process.cwd(),
        loader: "tsx",
        contents: `
          import { createRoot } from "react-dom/client";
          import { I18nProvider } from "@/lib/i18n";
          import { StoreProvider } from "@/state/store";
          import { TerminalWorkspace } from "@/components/TerminalWorkspace";

          const cfg = window.__termCfg;
          const bot = { id: "bot-ime", name: "Desk", busy: false, cwd: ${JSON.stringify(FAKE_CWD)} };
          const paneFocus = cfg.pane ? { sessionId: cfg.pane.sessionId } : null;
          createRoot(document.querySelector("#root")).render(
            <I18nProvider>
              <StoreProvider>
                <div style={{ display: "flex", flexDirection: "column", width: "100vw", height: "100vh" }}>
                  <div style={{ flex: "1 1 auto", minHeight: 0, display: "flex" }}>
                    <TerminalWorkspace bot={bot} visible={true} focusBlocked={false} paneFocus={paneFocus} onClose={() => {}} />
                  </div>
                  <button type="button" id="outside-target" style={{ height: 32, flexShrink: 0 }}>Outside</button>
                </div>
              </StoreProvider>
            </I18nProvider>,
          );
        `,
      },
      bundle: true,
      write: false,
      jsx: "automatic",
      format: "esm",
      loader: { ".css": "empty", ".svg": "text", ".png": "dataurl", ".woff2": "empty" },
      plugins: [{
        name: "url-stub",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /\?url$/ }, ({ path }) => ({ path, namespace: "url" }));
          pluginBuild.onLoad({ filter: /.*/, namespace: "url" }, () => ({ contents: "", loader: "text" }));
        },
      }],
      define: { "import.meta.env": "{}", "import.meta.glob": "Object" },
    });
    script = bundle.outputFiles[0].text;
    const { chromium } = require(PLAYWRIGHT!);
    browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
  });

  async function openTerminal(options: OpenOptions = {}) {
    const phone = Boolean(options.phone);
    const viewport = options.viewport ?? (phone ? { width: 390, height: 844 } : { width: 960, height: 640 });
    const page = await browser.newPage({
      viewport,
      hasTouch: phone,
      isMobile: phone,
      reducedMotion: "reduce",
      locale: "en-US",
    });
    onTestFinished(() => page.close());
    const cdp = await page.context().newCDPSession(page);
    onTestFinished(() => cdp.detach().catch(() => {}));

    const pane = options.pane ?? null;
    const targetSessionId = pane ? pane.sessionId : "session-main";
    const clipboardText = options.clipboardText ?? "";

    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/") {
        return route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>
            * { box-sizing: border-box; margin: 0; padding: 0; }
            html, body, #root { width: 100%; height: 100%; overflow: hidden; }
            ${xtermCss}
          </style></head><body><div id="root"></div></body></html>`,
        });
      }
      if (url.pathname.startsWith("/api/")) {
        if (url.pathname.endsWith("/terminal/resume")) return route.fulfill({ json: { ok: true } });
        if (url.pathname.startsWith("/api/bots")) return route.fulfill({ json: { bots: [], groups: [], routines: [], computerControl: {} } });
        if (url.pathname.startsWith("/api/instances")) return route.fulfill({ json: { instances: [] } });
        return route.fulfill({ json: {} });
      }
      return route.abort();
    });

    await page.addInitScript(`(() => {
      const sent = [];
      const panes = ${JSON.stringify(pane ? [{ sessionId: pane.sessionId, label: pane.label, main: false, exited: false }] : [])};
      window.__termCfg = ${JSON.stringify({ pane })};
      window.__sent = sent;
      window.__clipboard = ${JSON.stringify(clipboardText)};
      window.__openedSessions = [];
      window.EventSource = class FakeEventSource {
        close() {}
        addEventListener() {}
        removeEventListener() {}
      };
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          readText: async () => window.__clipboard,
          writeText: async (text) => { window.__clipboard = text; },
        },
      });
      window.ogb = {
        platform: "win32",
        clipboard: {
          readText: async () => window.__clipboard,
          writeText: async (text) => { window.__clipboard = text; },
        },
        terminal: {
          appearance: async () => null,
          readBot: async () => ({ panes }),
          open: async (input) => {
            const id = input.sessionId ?? "session-main";
            window.__openedSessions.push(id);
            return { id, cwd: ${JSON.stringify(FAKE_CWD)}, shell: "pwsh.exe", output: ${JSON.stringify(options.output ?? "$ ")}, seq: 1, exitCode: null };
          },
          write: async (id, data) => { sent.push({ id, data }); },
          resize: async () => {},
          onData: () => () => {},
          onExit: () => () => {},
          onError: () => () => {},
          onOpened: () => () => {},
          onClosed: () => () => {},
        },
      };
    })();`);

    await page.goto("http://wink.test/");
    await page.addScriptTag({ content: script, type: "module" });
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    // Wait until the target session has attached and xterm stdin is live.
    await expect.poll(() => page.evaluate((wantId) => {
      const ta = document.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea");
      const opened = window.__openedSessions ?? [];
      return Boolean(ta && !ta.readOnly && opened.includes(wantId));
    }, targetSessionId)).toBe(true);
    await page.evaluate(() => {
      document.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!.focus();
    });

    const sentFor = async (id = targetSessionId): Promise<string> =>
      page.evaluate((sessionId) => {
        const list = window.__sent ?? [];
        return list.filter((item) => item.id === sessionId).map((item) => item.data).join("");
      }, id);

    const clearSent = async () => {
      await page.evaluate(() => {
        if (window.__sent) window.__sent.length = 0;
      });
    };

    const settleFrames = async () => {
      await page.evaluate(() => new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      }));
    };

    return { page, cdp, targetSessionId, sentFor, clearSent, settleFrames };
  }

  async function composeSteps(cdp: CDPSession, steps: string[]) {
    for (const text of steps) {
      await cdp.send("Input.imeSetComposition", {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
      });
    }
  }

  function keyEvent(type: "keyDown" | "keyUp", key: KeyName, opts?: { modifiers?: number; text?: string }): CdpKeyParams {
    const info = KEYS[key];
    const params: CdpKeyParams = {
      type,
      key: info.key,
      code: info.code,
      windowsVirtualKeyCode: info.keyCode,
      nativeVirtualKeyCode: info.keyCode,
    };
    if (opts?.modifiers) params.modifiers = opts.modifiers;
    const text = opts?.text ?? (type === "keyDown" && !opts?.modifiers ? info.text : undefined);
    if (text !== undefined) {
      params.text = text;
      params.unmodifiedText = text;
    }
    return params;
  }

  // Pipelined commit + ending key in the same Chromium input burst (mirrors OS IME commit right before the ending key).
  async function commitAndKey(cdp: CDPSession, committed: string, key: KeyName, modifiers?: number) {
    await Promise.all([
      cdp.send("Input.insertText", { text: committed }),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", key, { modifiers })),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", key, { modifiers })),
    ]);
  }

  it("Korean: delivers composed Hangul whole, once and before Enter", async () => {
    const { cdp, sentFor, settleFrames } = await openTerminal();
    await composeSteps(cdp, ["ㅇ", "아", "안"]);
    await cdp.send("Input.insertText", { text: "안" });
    await composeSteps(cdp, ["ㄴ", "녀"]);
    await Promise.all([
      cdp.send("Input.imeSetComposition", { text: "녕", selectionStart: 1, selectionEnd: 1 }),
      cdp.send("Input.insertText", { text: "녕" }),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", "Enter")),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", "Enter")),
    ]);
    await expect.poll(() => sentFor()).toContain("\r");
    await settleFrames();
    expect(await sentFor()).toBe("안녕\r");

    await composeSteps(cdp, ["ㅎ", "하", "한"]);
    await cdp.send("Input.insertText", { text: "한" });
    await composeSteps(cdp, ["ㄱ", "그"]);
    await Promise.all([
      cdp.send("Input.imeSetComposition", { text: "글", selectionStart: 1, selectionEnd: 1 }),
      cdp.send("Input.insertText", { text: "글" }),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", "Enter")),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", "Enter")),
    ]);
    await expect.poll(async () => (await sentFor()).split("\r").length - 1).toBe(2);
    await settleFrames();
    expect(await sentFor()).toBe("안녕\r한글\r");
  });

  it("Japanese: delivers kana-to-kanji conversion whole, once and before Enter", async () => {
    const { cdp, sentFor, settleFrames } = await openTerminal();
    // Candidate confirm (keyCode 229) commits kanji without submitting Enter.
    await composeSteps(cdp, ["に", "にほ", "にほん", "にほんご"]);
    await Promise.all([
      cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Process", code: "Enter", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 }),
      cdp.send("Input.insertText", { text: "日本語" }),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", "Enter")),
    ]);
    await settleFrames();
    expect(await sentFor()).toBe("日本語");

    // A candidate longer than its reading followed immediately by real Enter.
    await composeSteps(cdp, ["あ"]);
    await commitAndKey(cdp, "ありがとう", "Enter");
    await expect.poll(() => sentFor()).toContain("\r");
    await settleFrames();
    expect(await sentFor()).toBe("日本語ありがとう\r");
  });

  it("Chinese: delivers pinyin-to-hanzi conversion whole, once and before Enter", async () => {
    const { cdp, sentFor, settleFrames } = await openTerminal();
    await composeSteps(cdp, ["n", "ni", "nihao"]);
    await commitAndKey(cdp, "你好世界", "Enter");
    await expect.poll(() => sentFor()).toContain("\r");
    await settleFrames();
    expect(await sentFor()).toBe("你好世界\r");
  });

  it("ended by Space: delivers composed text before Space", async () => {
    const { cdp, sentFor, settleFrames } = await openTerminal();
    await Promise.all([
      cdp.send("Input.imeSetComposition", { text: "한", selectionStart: 1, selectionEnd: 1 }),
      cdp.send("Input.insertText", { text: "한" }),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", "Space")),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", "Space")),
    ]);
    await expect.poll(() => sentFor()).toContain(" ");
    await settleFrames();
    expect(await sentFor()).toBe("한 ");
  });

  it("ended by Tab: delivers composed text before Tab", async () => {
    const { cdp, sentFor, settleFrames } = await openTerminal();
    await Promise.all([
      cdp.send("Input.imeSetComposition", { text: "파일", selectionStart: 2, selectionEnd: 2 }),
      cdp.send("Input.insertText", { text: "파일" }),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", "Tab")),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", "Tab")),
    ]);
    await expect.poll(() => sentFor()).toContain("\t");
    await settleFrames();
    expect(await sentFor()).toBe("파일\t");
  });

  it("ended by an arrow key: delivers composed text before ArrowLeft", async () => {
    const { cdp, sentFor, settleFrames } = await openTerminal();
    await Promise.all([
      cdp.send("Input.imeSetComposition", { text: "가나", selectionStart: 2, selectionEnd: 2 }),
      cdp.send("Input.insertText", { text: "가나" }),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", "ArrowLeft")),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", "ArrowLeft")),
    ]);
    await expect.poll(() => sentFor()).toContain("\x1b[D");
    await settleFrames();
    expect(await sentFor()).toBe("가나\x1b[D");
  });

  it("ended by Ctrl+C: delivers composed text before ^C", async () => {
    const { cdp, sentFor, settleFrames } = await openTerminal();
    await Promise.all([
      cdp.send("Input.imeSetComposition", { text: "중지", selectionStart: 2, selectionEnd: 2 }),
      cdp.send("Input.insertText", { text: "중지" }),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", "Control", { modifiers: 2 })),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", "c", { modifiers: 2 })),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", "c", { modifiers: 2 })),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", "Control")),
    ]);
    await expect.poll(() => sentFor()).toContain("\x03");
    await settleFrames();
    expect(await sentFor()).toBe("중지\x03");
  });

  it("ended by a click elsewhere: commits in-progress text whole and once", async () => {
    const { page, cdp, sentFor, settleFrames } = await openTerminal();
    await composeSteps(cdp, ["ㅇ", "아", "안"]);
    await page.locator("#outside-target").click();
    await expect.poll(() => sentFor()).toBe("안");
    await settleFrames();
    expect(await sentFor()).toBe("안");

    // Returning to the terminal keeps typing cleanly with no duplicate of the committed syllable.
    await page.locator(".xterm-screen").click();
    await page.keyboard.type("!");
    await page.keyboard.press("Enter");
    await expect.poll(() => sentFor()).toContain("\r");
    await settleFrames();
    expect(await sentFor()).toBe("안!\r");
  });

  it("ended by a fast second word: preserves both words whole, once and in order", async () => {
    const { cdp, sentFor, settleFrames } = await openTerminal();
    // Back-to-back words with Space and without Space, all pipelined with no pause.
    await Promise.all([
      cdp.send("Input.imeSetComposition", { text: "안", selectionStart: 1, selectionEnd: 1 }),
      cdp.send("Input.insertText", { text: "안" }),
      cdp.send("Input.imeSetComposition", { text: "녕", selectionStart: 1, selectionEnd: 1 }),
      cdp.send("Input.insertText", { text: "녕" }),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", "Space")),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", "Space")),
      cdp.send("Input.imeSetComposition", { text: "한국", selectionStart: 2, selectionEnd: 2 }),
      cdp.send("Input.insertText", { text: "한국" }),
      cdp.send("Input.imeSetComposition", { text: "어", selectionStart: 1, selectionEnd: 1 }),
      cdp.send("Input.insertText", { text: "어" }),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", "Enter")),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", "Enter")),
    ]);
    await expect.poll(() => sentFor()).toContain("\r");
    await settleFrames();
    expect(await sentFor()).toBe("안녕 한국어\r");
  });

  it("Backspace inside a syllable: edits jamo without sending intermediate text or DEL", async () => {
    const { cdp, sentFor, settleFrames } = await openTerminal();
    await composeSteps(cdp, ["ㅇ", "아", "안"]);
    await cdp.send("Input.insertText", { text: "안" });
    await settleFrames();
    expect(await sentFor()).toBe("안");

    // Step 1: backspace inside a syllable to empty it completely — must NOT delete "안".
    await composeSteps(cdp, ["ㅎ", "하"]);
    await Promise.all([
      cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Process", code: "Backspace", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 }),
      cdp.send("Input.imeSetComposition", { text: "ㅎ", selectionStart: 1, selectionEnd: 1 }),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", "Backspace")),
    ]);
    await Promise.all([
      cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Process", code: "Backspace", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 }),
      cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 }),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", "Backspace")),
    ]);
    await settleFrames();
    expect(await sentFor()).toBe("안");

    // Step 2: backspace inside a syllable to change final jamo ("한" -> "하" -> "함"), then commit.
    await composeSteps(cdp, ["ㅎ", "하", "한"]);
    await Promise.all([
      cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Process", code: "Backspace", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 }),
      cdp.send("Input.imeSetComposition", { text: "하", selectionStart: 1, selectionEnd: 1 }),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", "Backspace")),
    ]);
    await composeSteps(cdp, ["함"]);
    await cdp.send("Input.insertText", { text: "함" });
    await expect.poll(() => sentFor()).toBe("안함");
    await settleFrames();
    expect(await sentFor()).toBe("안함");
  });

  it.each([
    { engine: "Claude", sessionId: "pane-claude", label: "Builder | Claude Opus | high" },
    { engine: "Codex", sessionId: "pane-codex", label: "Helper | Codex | high" },
  ])("Shift+Enter in a $engine pane: delivers composed text before Shift+Enter", async ({ sessionId, label }) => {
    const { page, cdp, sentFor, clearSent, settleFrames } = await openTerminal({ pane: { sessionId, label } });
    // Capture what plain Shift+Enter sends in this pane without composition.
    await page.keyboard.down("Shift");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Shift");
    await expect.poll(() => sentFor()).not.toBe("");
    await settleFrames();
    const shiftEnter = await sentFor();
    await clearSent();

    // Compose Hangul and immediately end with Shift+Enter.
    await Promise.all([
      cdp.send("Input.imeSetComposition", { text: "한글", selectionStart: 2, selectionEnd: 2 }),
      cdp.send("Input.insertText", { text: "한글" }),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", "Shift", { modifiers: 8 })),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", "Enter", { modifiers: 8, text: "\r" })),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", "Enter", { modifiers: 8 })),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", "Shift")),
    ]);
    await expect.poll(() => sentFor()).toContain(shiftEnter);
    await settleFrames();
    expect(await sentFor()).toBe(`한글${shiftEnter}`);
  });

  it("paste in the middle: preserves composed text before pasted text", async () => {
    const { page, cdp, sentFor, settleFrames } = await openTerminal({ clipboardText: "CLIP" });
    await composeSteps(cdp, ["ㅎ", "하", "한"]);
    // Simulate Ctrl+V firing native paste right after compositionend completes (without touching host clipboard).
    await page.evaluate(() => {
      window.addEventListener("compositionend", () => {
        queueMicrotask(() => {
          const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          const target = active ?? document.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!;
          const dt = new DataTransfer();
          dt.setData("text/plain", "PASTE");
          target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
        });
      }, { capture: true, once: true });
    });
    await cdp.send("Input.insertText", { text: "한" });
    await expect.poll(() => sentFor()).toContain("PASTE");
    await settleFrames();
    expect(await sentFor()).toBe("한PASTE");

    // Also check Shift+Insert paste right after composition commit.
    await Promise.all([
      cdp.send("Input.imeSetComposition", { text: "글", selectionStart: 1, selectionEnd: 1 }),
      cdp.send("Input.insertText", { text: "글" }),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", "Shift", { modifiers: 8 })),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", "Insert", { modifiers: 8 })),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", "Insert", { modifiers: 8 })),
      cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", "Shift")),
    ]);
    await expect.poll(() => sentFor()).toContain("CLIP");
    await settleFrames();
    expect(await sentFor()).toBe("한PASTE글CLIP");
  });

  it("phone width: delivers composed CJK text whole, once and before Enter", async () => {
    const { page, cdp, sentFor, settleFrames } = await openTerminal({ phone: true });
    // Confirm the phone layout (back arrow button in header) is active.
    expect(await page.locator('header button[aria-label="Chat"]').count()).toBe(1);
    await composeSteps(cdp, ["ㅇ", "아", "안"]);
    await cdp.send("Input.insertText", { text: "안" });
    await composeSteps(cdp, ["ㄴ", "녀", "녕"]);
    await commitAndKey(cdp, "녕", "Space");
    await composeSteps(cdp, ["ㅅ", "세"]);
    await cdp.send("Input.insertText", { text: "세" });
    await composeSteps(cdp, ["ㄱ", "계"]);
    await commitAndKey(cdp, "계", "Enter");
    await expect.poll(() => sentFor()).toContain("\r");
    await settleFrames();
    expect(await sentFor()).toBe("안녕 세계\r");
  });

  it("Latin typing letter for letter: sends every character once in order", async () => {
    const { page, sentFor, settleFrames } = await openTerminal();
    await page.keyboard.type("echo Hello, World! 123");
    await page.keyboard.press("Backspace");
    await page.keyboard.type("4");
    await page.keyboard.press("Enter");
    await expect.poll(() => sentFor()).toContain("\r");
    await settleFrames();
    expect(await sentFor()).toBe("echo Hello, World! 123\x7f4\r");
  });

  const overlayShown = (page: Page) => page.evaluate(() => Boolean(document.querySelector(".composition-view.active")));

  async function drag(page: Page, x: number) {
    const top = await page.evaluate(() => document.querySelector(".xterm-screen")!.getBoundingClientRect().top + 6);
    await page.mouse.move(2, top);
    await page.mouse.down();
    await page.mouse.move(x, top);
    await page.mouse.up();
  }

  it("a click inside the terminal leaves the open syllable whole", async () => {
    const { page, cdp, sentFor, settleFrames } = await openTerminal();
    await composeSteps(cdp, ["ㅎ", "하"]);
    await page.locator(".xterm-screen").click();
    await settleFrames();
    expect(await sentFor()).toBe("");
    await composeSteps(cdp, ["한"]);
    await commitAndKey(cdp, "한", "Enter");
    await expect.poll(() => sentFor()).toContain("\r");
    await settleFrames();
    expect(await sentFor()).toBe("한\r");
    expect(await overlayShown(page)).toBe(false);
  });

  it("a syllable begun while Shift+Insert reads the clipboard stays open behind the paste", async () => {
    const { page, cdp, sentFor, settleFrames } = await openTerminal();
    await page.evaluate(() => {
      navigator.clipboard.readText = () => new Promise((resolve) => {
        window.addEventListener("clipboard-ready", () => resolve("CLIP"), { once: true });
      });
    });
    await cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", "Insert", { modifiers: 8 }));
    await cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", "Insert", { modifiers: 8 }));
    await composeSteps(cdp, ["ㅎ", "하"]);
    await page.evaluate(() => { window.dispatchEvent(new Event("clipboard-ready")); });
    await expect.poll(() => sentFor()).toContain("CLIP");
    await settleFrames();
    expect(await sentFor()).toBe("CLIP");
    // An emptied box drops the syllable in the keyboard itself.
    expect(await page.evaluate(() => document.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!.value)).toBe("하");
    await composeSteps(cdp, ["한"]);
    await commitAndKey(cdp, "한", "Enter");
    await expect.poll(() => sentFor()).toContain("\r");
    await settleFrames();
    expect(await sentFor()).toBe("CLIP한\r");
  });

  it.each([".", "?", "!", "1", "/"])("%s typed in Korean mode arrives before the Enter after it", async (mark) => {
    const { cdp, sentFor, settleFrames } = await openTerminal();
    const typed = () => Promise.all([
      cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Process", code: "Period", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 }),
      commitAndKey(cdp, mark, "Enter"),
    ]);
    await typed();
    await expect.poll(() => sentFor()).toContain("\r");
    await settleFrames();
    expect(await sentFor()).toBe(`${mark}\r`);

    await composeSteps(cdp, ["ㅇ", "요"]);
    await cdp.send("Input.insertText", { text: "요" });
    await settleFrames();
    await typed();
    await expect.poll(async () => (await sentFor()).split("\r").length - 1).toBe(2);
    await settleFrames();
    expect(await sentFor()).toBe(`${mark}\r요${mark}\r`);
  });

  it.each(["Meta", "HanjaMode", "Convert", "AudioVolumeUp"] as const)("%s leaves the open syllable whole", async (name) => {
    const { cdp, sentFor, settleFrames } = await openTerminal();
    await composeSteps(cdp, ["ㅎ", "하"]);
    await cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", name));
    await cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", name));
    await composeSteps(cdp, ["韓"]);
    await commitAndKey(cdp, "韓", "Enter");
    await expect.poll(() => sentFor()).toContain("\r");
    await settleFrames();
    expect(await sentFor()).toBe("韓\r");
  });

  it("an emoji put in right after a syllable arrives once, behind it", async () => {
    const { cdp, sentFor, settleFrames } = await openTerminal();
    await composeSteps(cdp, ["ㅎ", "한"]);
    await Promise.all([
      cdp.send("Input.insertText", { text: "한" }),
      cdp.send("Input.insertText", { text: "😀" }),
    ]);
    await expect.poll(() => sentFor()).toContain("😀");
    await settleFrames();
    expect(await sentFor()).toBe("한😀");
  });

  it("Enter on an open syllable sends it once and the next one starts new", async () => {
    const { page, cdp, sentFor, settleFrames } = await openTerminal();
    await composeSteps(cdp, ["ㅎ", "하"]);
    await cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", "Enter"));
    await cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", "Enter"));
    await expect.poll(() => sentFor()).toBe("하\r");
    expect(await overlayShown(page)).toBe(false);
    await composeSteps(cdp, ["ㄴ", "나"]);
    await commitAndKey(cdp, "나", "Tab");
    await expect.poll(() => sentFor()).toContain("\t");
    await settleFrames();
    expect(await sentFor()).toBe("하\r나\t");
  });

  it.each(["Shift+Insert", "a native paste"])("%s on an open syllable sends it first and hides its overlay", async (way) => {
    const { page, cdp, sentFor, settleFrames } = await openTerminal({ clipboardText: "CLIP" });
    await composeSteps(cdp, ["ㅎ", "한"]);
    if (way === "Shift+Insert") {
      await cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", "Insert", { modifiers: 8 }));
    } else {
      await page.evaluate(() => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", "CLIP");
        document.activeElement!.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
      });
    }
    await expect.poll(() => sentFor()).toContain("CLIP");
    await settleFrames();
    expect(await sentFor()).toBe("한CLIP");
    expect(await overlayShown(page)).toBe(false);
  });

  it("Ctrl+C copies what was selected in the middle of a syllable and hides the overlay", async () => {
    const { page, cdp, sentFor, settleFrames } = await openTerminal();
    await composeSteps(cdp, ["ㅎ", "한"]);
    await drag(page, 60);
    await cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", "Control", { modifiers: 2 }));
    await cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", "c", { modifiers: 2 }));
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("$");
    await settleFrames();
    expect(await sentFor()).toBe("한");
    expect(await overlayShown(page)).toBe(false);
  });

  // A headless browser keeps a clipboard of its own, so this paste is the browser's real one and the PC's stays untouched.
  async function fillClipboard(page: Page, text: string) {
    await page.evaluate((copied) => {
      window.addEventListener("copy", (event) => {
        event.clipboardData!.setData("text/plain", copied);
        event.preventDefault();
        event.stopImmediatePropagation();
      }, { capture: true, once: true });
      document.execCommand("copy");
    }, text);
  }
  async function realPaste(cdp: CDPSession, way: string) {
    if (way === "Ctrl+V") {
      await cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", "v", { modifiers: 2 }));
      await cdp.send("Input.dispatchKeyEvent", keyEvent("keyUp", "v", { modifiers: 2 }));
    } else {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "", code: "", windowsVirtualKeyCode: 0, nativeVirtualKeyCode: 0, commands: ["paste"] });
    }
  }
  const rightClick = (page: Page) => page.evaluate(() => {
    const screen = document.querySelector(".xterm-screen")!;
    const { left, top } = screen.getBoundingClientRect();
    screen.dispatchEvent(new MouseEvent("contextmenu", { button: 2, clientX: left + 4, clientY: top + 6, bubbles: true, cancelable: true }));
  });
  const typeMark = (cdp: CDPSession, mark: string) => Promise.all([
    cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Process", code: "Period", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 }),
    cdp.send("Input.insertText", { text: mark }),
  ]);

  it.each(["Ctrl+V", "the menu's Paste"])("%s in the middle of a syllable puts the text in once, behind it", async (way) => {
    const { page, cdp, sentFor, settleFrames } = await openTerminal();
    await fillClipboard(page, "CLIP");
    for (const sent of ["한CLIP", "한CLIP한CLIP"]) {
      await composeSteps(cdp, ["ㅎ", "하", "한"]);
      await realPaste(cdp, way);
      await expect.poll(() => sentFor()).toContain(sent);
      await settleFrames();
      expect(await sentFor()).toBe(sent);
      expect(await overlayShown(page)).toBe(false);
    }
    await composeSteps(cdp, ["ㄴ", "나"]);
    await commitAndKey(cdp, "나", "Enter");
    await expect.poll(() => sentFor()).toContain("\r");
    await settleFrames();
    expect(await sentFor()).toBe("한CLIP한CLIP나\r");
  });

  it.each([".", "?", "!", "1", "/"])("%s typed in Korean mode after a real paste arrives, also with Enter right after", async (mark) => {
    const { page, cdp, sentFor, settleFrames } = await openTerminal();
    await fillClipboard(page, "CLIP");
    await realPaste(cdp, "Ctrl+V");
    await expect.poll(() => sentFor()).toBe("CLIP");
    await typeMark(cdp, mark);
    await settleFrames();
    expect(await sentFor()).toBe(`CLIP${mark}`);

    await realPaste(cdp, "the menu's Paste");
    await expect.poll(() => sentFor()).toBe(`CLIP${mark}CLIP`);
    await Promise.all([typeMark(cdp, mark), cdp.send("Input.dispatchKeyEvent", keyEvent("keyDown", "Enter"))]);
    await expect.poll(() => sentFor()).toContain("\r");
    await settleFrames();
    expect(await sentFor()).toBe(`CLIP${mark}CLIP${mark}\r`);
  });

  it.each([false, true])("a right click in the middle of a syllable, then the menu's Paste, keeps both once (text selected: %s)", async (selected) => {
    const { page, cdp, sentFor, settleFrames } = await openTerminal();
    await fillClipboard(page, "CLIP");
    await composeSteps(cdp, ["ㅎ", "하", "한"]);
    if (selected) await drag(page, 60);
    await rightClick(page);
    await settleFrames();
    await realPaste(cdp, "the menu's Paste");
    await expect.poll(() => sentFor()).toContain("CLIP");
    await typeMark(cdp, ".");
    await settleFrames();
    expect(await sentFor()).toBe("한CLIP.");
    expect(await overlayShown(page)).toBe(false);
  });

  it.each([
    ["plain", "$ ", "one\rtwo\rthree"],
    ["bracketed", "$ \x1b[?2004h", "\x1b[200~one\rtwo\rthree\x1b[201~"],
  ])("a real %s paste of several lines arrives once between Latin letters", async (_mode, output, pasted) => {
    const { page, cdp, sentFor, settleFrames } = await openTerminal({ output });
    await fillClipboard(page, "one\r\ntwo\nthree");
    await page.keyboard.type("a");
    await realPaste(cdp, "Ctrl+V");
    await page.keyboard.type("b");
    await expect.poll(() => sentFor()).toContain("b");
    await settleFrames();
    expect(await sentFor()).toBe(`a${pasted}b`);
  });

  it.each(["a right click on a selection", "a replaced word"])("%s leaves nothing behind that eats the next full stop", async (way) => {
    const { page, cdp, sentFor, settleFrames } = await openTerminal();
    if (way === "a replaced word") {
      await page.evaluate(() => {
        const area = document.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!;
        area.value = "word";
        area.dispatchEvent(new InputEvent("input", { data: "word", inputType: "insertReplacementText", bubbles: true, composed: true }));
      });
    } else {
      await drag(page, 60);
      await rightClick(page);
    }
    expect(await page.evaluate(() => document.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!.value)).not.toBe("");
    await typeMark(cdp, ".");
    await settleFrames();
    expect(await sentFor()).toBe(".");
  });
});
