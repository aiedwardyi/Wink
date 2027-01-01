// @vitest-environment happy-dom
import { writeFileSync } from "node:fs";
import { createServer, get } from "node:http";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { botFiles, linkedFetch } from "../../server/testing/linked-fetch";
import { spacedLinks } from "../../shared/markdown-pictures";
import { ChatMarkdown, isRelativeHref, resolveRelativePath, settleStreamTail, streamBlocks, warmMarkdown } from "./ChatMarkdown";
import { LinkedText } from "./LinkedText";
import { linkedFileSrc, localLinks } from "@/lib/chat-media";
import { applyLocale } from "@/lib/i18n";
import { closeAllTabs, closeShow, followPane, lastShown, PANE_TABS_KEY, paneTabs, setFront, showItem, showMedia } from "@/lib/show-pane";
import { applySkin } from "@/lib/skins";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("shiki", () => ({ codeToHtml: async (code: string) => `<pre><code>${code}</code></pre>` }));

beforeEach(() => localStorage.setItem("omb-reply-style", "live"));
afterEach(() => { localStorage.removeItem("omb-reply-style"); act(() => closeShow()); });

describe("web links", () => {
  it.each(["README.md", "deploy.sh", "file.ts", "notes.ai", "v1.0.259", "e.g.", "file.tsx", "file.js", "file.json", "file.py", "file.txt", "file.yml", "file.log", "www.notes.ai", "example.technology"])("keeps %s plain in user and bot text", (text) => {
    for (const Component of [LinkedText, ChatMarkdown]) {
      const host = document.createElement("div");
      host.innerHTML = renderToStaticMarkup(createElement(Component, { text }));
      expect(host.querySelector("a")).toBeNull();
      expect(host.textContent).toBe(text);
    }
  });

  it.each([["user", LinkedText], ["bot", ChatMarkdown]] as const)("links common domains in %s text", (kind, Component) => {
    const text = "starzum.com x.co.kr www.x.io";
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(Component, { text }));
    expect([...host.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual([
      "https://starzum.com", "https://x.co.kr", kind === "bot" ? "http://www.x.io" : "https://www.x.io",
    ]);
    expect(host.textContent).toBe(text);
  });

  it.each([
    ["https://example.com/Edward's-notes", "https://example.com/Edward's-notes"],
    ["www.starzum.com/Edward's-notes", "https://www.starzum.com/Edward's-notes"],
    ["'www.starzum.com/notes'", "https://www.starzum.com/notes"],
  ])("keeps apostrophes inside %s and surrounding quotes outside", (text, href) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(LinkedText, { text }));
    expect(host.querySelector("a")?.getAttribute("href")).toBe(href);
    expect(host.textContent).toBe(text);
  });

  it.each(["https://starzum.com", "www.x.io", "http://x.co.kr", "https://notes.ai", "http://x.io/a", "https://STARZUM.COM", "https://example.technology", "https://한글.kr"])("links %s in a bot reply", (text) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    const link = host.querySelector("a");
    expect(link?.textContent).toBe(text);
    const href = text.startsWith("http") ? text : `${text.startsWith("www.") ? "http" : "https"}://${text}`;
    expect(new URL(link?.getAttribute("href") ?? "about:blank").href).toBe(new URL(href).href);
    expect(link?.target).toBe("_blank");
  });

  it("keeps files, versions, code and existing email links unchanged", () => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text: "file.ts v1.0.259 e.g. `starzum.com` person@example.com [notes](file.ts)" }));
    expect([...host.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual(["mailto:person@example.com"]);
    expect(host.querySelector("code")?.textContent).toBe("starzum.com");
  });

  it("leaves explicit markdown labels and paths intact and trims sentence punctuation", () => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text: "(starzum.com/a(b)). [starzum.com](https://example.org) [www.notes.ai](https://www.notes.ai) ./starzum.com wrong.invalidtld file.ts" }));
    expect([...host.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual(["https://starzum.com/a(b)", "https://example.org", "https://www.notes.ai"]);
  });
});

describe("embedded pictures", () => {
  const img = (props: Record<string, unknown>) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { threadId: "t1", ...props } as Parameters<typeof ChatMarkdown>[0]));
    return host;
  };

  it.each([
    ["![x](<C:\\Users\\me\\pic.png>)", undefined, "C:\\Users\\me\\pic.png"],
    ["![x](file:///C:/Users/me/pic.png)", undefined, "C:/Users/me/pic.png"],
    ["![x](/home/me/pic.png)", undefined, "/home/me/pic.png"],
  ])("draws %s through the linked-file route", (text, baseDir, path) => {
    expect(img({ text, baseDir }).querySelector("img")?.getAttribute("src")).toBe(`/api/threads/t1/linked-file?path=${encodeURIComponent(path)}`);
  });

  it("draws only the alt text of a file-path picture where local links are off", () => {
    const text = "![x](<C:\\Users\\me\\pic.png>)";
    const host = img({ text, baseDir: "C:\\bot", localLinks: false });
    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toBe("x");
  });

  it.each(["./api/attachments/a.png", "assets/icon.svg", "shots/pic.png"])("keeps the relative picture %s as a web one", (src) => {
    expect(img({ text: `![x](${src})`, baseDir: "C:\\bot" }).querySelector("img")?.getAttribute("src")).toBe(src);
  });

  it.each(["![x](C:\\Users\\me\\.orbit\\_a\\-b\\pic.png)", "![x](<C:\\Users\\me\\.orbit\\_a\\-b\\pic.png>)"])("keeps every backslash of %s", (text) => {
    expect(img({ text }).querySelector("img")?.getAttribute("src")).toBe(`/api/threads/t1/linked-file?path=${encodeURIComponent("C:\\Users\\me\\.orbit\\_a\\-b\\pic.png")}`);
  });

  it.each([
    ["![x](C:/bot/Export(final)/chart.png)", "C:/bot/Export(final)/chart.png"],
    ["![x](C:/bot/R&D/chart.png)", "C:/bot/R&D/chart.png"],
  ])("keeps %s's forward-slash path as written", (text, path) => {
    expect(img({ text }).querySelector("img")?.getAttribute("src")).toBe(`/api/threads/t1/linked-file?path=${encodeURIComponent(path)}`);
  });

  it("draws the alt text of a local picture while the reply streams and the picture once it settles", () => {
    const text = "![x](C:\\Users\\me\\pic.png) and more";
    const live = img({ text, streaming: true });
    expect(live.querySelector("img")).toBeNull();
    expect(live.textContent).toBe("x and more");
    expect(img({ text }).querySelector("img")?.getAttribute("src")).toBe(`/api/threads/t1/linked-file?path=${encodeURIComponent("C:\\Users\\me\\pic.png")}`);
  });

  it("draws a web picture while the reply streams", () => {
    expect(img({ text: "![x](https://example.com/a.png)", streaming: true }).querySelector("img")?.getAttribute("src")).toBe("https://example.com/a.png");
  });

  it.each(["https://example.com/a.png", "//cdn.example.com/a.png", "/api/attachments/a.png", "/app-icon-192.png?v=2", "/avatars/icon-31-wink.png"])("keeps %s as the picture's own address", (src) => {
    expect(img({ text: `![x](${src})`, baseDir: "C:\\bot" }).querySelector("img")?.getAttribute("src")).toBe(src);
  });
});

describe("links to a bot's own files", () => {
  beforeEach(() => { vi.stubGlobal("ogb", {}); });
  afterEach(() => { vi.unstubAllGlobals(); });
  const html = (props: Record<string, unknown>) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { threadId: "t1", ...props } as Parameters<typeof ChatMarkdown>[0]));
    return host;
  };

  it.each([
    ["[plan](C:/My work/trip plan.pdf)", "C:/My work/trip plan.pdf"],
    ["[plan](C:\\My work\\trip plan (2).pdf)", "C:\\My work\\trip plan (2).pdf"],
    ["[plan](trip plan.pdf)", "C:\\bot\\trip plan.pdf"],
  ])("opens %s, spaces and all", (text, path) => {
    const link = html({ text: `See ${text} now`, baseDir: "C:\\bot" });
    expect(link.querySelector("[data-file-link]")?.getAttribute("title")).toBe(path);
    expect(link.textContent).toBe("See plan now");
  });

  it.each(["[a](some words here)", "`[a](C:/My work/a.pdf)`", "```\n[a](C:/My work/a.pdf)\n```", '[a](C:/work/a.pdf "My plan")', "[a](https://example.com/a b.pdf)"])("reads %s as before", (text) => {
    expect(spacedLinks(text)).toBe(text);
  });

  it("tells two files of one name apart by the words of their links, else their folders", () => {
    const cards = (text: string) => [...html({ text }).querySelectorAll("[data-show-card]")].map((card) => card.textContent);
    expect(cards("[The first](C:/w/one/index.html)\n\n[The second](C:/w/two/index.html)")).toEqual(["index.htmlWeb page · The first", "index.htmlWeb page · The second"]);
    expect(cards("[index.html](C:/w/one/index.html)\n\n[index.html](C:/w/two/index.html)")).toEqual(["index.htmlWeb page · one", "index.htmlWeb page · two"]);
    expect(cards("[The first](C:/w/one/index.html)\n\n[Notes](C:/w/two/notes.html)")).toEqual(["index.htmlWeb page", "notes.htmlWeb page"]);
  });
});

// warm-views swallows a throw, so a hook in react-markdown would silently undo the warm.
it("warms the parser outside a render", () => {
  expect(() => warmMarkdown()).not.toThrow();
});

describe("ChatMarkdown streaming", () => {
  it("preserves code card identity and spoiler state across deltas and settle", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const text = "```js\nconsole.log('stable');\n```\n\n~~answer~~";
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text, streaming: true })));
      const card = host.querySelector(".chat-md")?.firstElementChild;
      const copy = card?.querySelector("button");
      await act(async () => (host.querySelector('[aria-label="Reveal spoiler"]') as HTMLButtonElement).click());
      await act(async () => root.render(createElement(ChatMarkdown, { text: `${text}\n\nMore text.`, streaming: true })));
      expect.soft(host.querySelector(".chat-md")?.firstElementChild).toBe(card);
      expect.soft(host.querySelector('[aria-label="Hide spoiler"]')).not.toBeNull();
      await act(async () => root.render(createElement(ChatMarkdown, { text: `${text}\n\nMore text.`, streaming: false })));
      expect.soft(host.querySelector(".chat-md")?.firstElementChild).toBe(card);
      expect.soft(host.querySelector(".chat-md button")).toBe(copy);
      expect.soft(host.querySelector('[aria-label="Hide spoiler"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("ChatMarkdown code highlight on remount", () => {
  // Static markup runs no effects, so it is exactly what a switch back paints first.
  const firstPaint = (text: string) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    return host;
  };

  it("paints a block highlighted on its first frame once it was highlighted, even if it went away first", async () => {
    const kept = "```ts\nconst kept = 1;\n```";
    const left = "```ts\nconst left = 2;\n```";
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text: kept })));
      await vi.waitFor(() => expect(host.querySelector("pre.text-ink")).toBeNull());
      act(() => root.render(createElement(ChatMarkdown, { text: left })));
      act(() => root.render(createElement(ChatMarkdown, { text: kept })));
      await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
    for (const text of [kept, left]) {
      const painted = firstPaint(text);
      expect(painted.querySelector("pre.text-ink"), text).toBeNull();
      expect(painted.querySelector("pre")?.textContent, text).toBe(text.split("\n")[1]);
    }
  });
});

describe("ChatMarkdown numbered lists", () => {
  it("keeps the typed number when a list starts partway", () => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text: "1. one\n2. two\n\n**Next**\n\n11. eleven\n12. twelve" }));
    expect([...host.querySelectorAll("ol")].map((list) => list.start)).toEqual([1, 11]);
  });
});

/** Every list item as it reads: the number drawn in front of it, then its own words. */
const drawn = (root: Element) =>
  [...root.querySelectorAll("li")].map((item) => {
    const list = item.parentElement!;
    const own = document.createElement("li");
    own.innerHTML = item.innerHTML;
    for (const inner of own.querySelectorAll("ul, ol, p ~ p, div")) inner.remove();
    const text = own.textContent!.trim().replace(/\s+/g, " ");
    if (list.tagName === "UL") return `• ${text}`.trim();
    if (item.classList.contains("list-none")) return text;
    let count = Number(list.getAttribute("start") ?? 1);
    for (const each of list.children) {
      if (each.hasAttribute("value")) count = Number(each.getAttribute("value"));
      if (each === item) break;
      count += 1;
    }
    return `${count}) ${text}`;
  });

describe("ChatMarkdown date lines", () => {
  const show = (text: string, reply = false) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text, reply }));
    return host;
  };

  it.each([
    ["a date in a numbered item", "3. 2025. 3. 14. Paid 40 coins", ["3) 2025. 3. 14. Paid 40 coins"]],
    ["a wrapped date in a numbered item", "1. 2025. 3. 14. Paid\n   more words\n2. Next", ["1) 2025. 3. 14. Paid more words", "2) Next"]],
    ["dates below each other", "2025. 3. 14. 송금\n2025. 4. 2. 통화\n2025. 5. 1. 접수", ["2025. 3. 14. 송금", "2025. 4. 2. 통화", "2025. 5. 1. 접수"]],
    ["dates with blank lines between", "2025. 3. 14. a\n\n2025. 4. 2. b", ["2025. 3. 14. a", "2025. 4. 2. b"]],
    ["dates in a quote", "> 2025. 3. 14. a\n> 2025. 4. 2. b", ["2025. 3. 14. a", "2025. 4. 2. b"]],
    ["dates behind bullets", "- 2025. 3. 14. a\n- 2025. 4. 2. b", ["•", "2025. 3. 14. a", "•", "2025. 4. 2. b"]],
    ["a date before real items", "2025. 3. 14. a\n1. b\n2. c", ["2025. 3. 14. a", "1) b", "2) c"]],
    ["a date between real items", "1. a\n2. b\n2025. 3. 14. c\n3. d\n4. e", ["1) a", "2) b", "2025. 3. 14. c", "3) d", "4) e"]],
    ["a year and a month", "2025. 3.", ["2025. 3."]],
    ["a year alone", "2025.", ["2025."]],
    ["a year and words", "2025. words\n2024. more", ["2025. words", "2024. more"]],
    ["the first and last year", "1899. a\n1900. b\n2099. c\n2100. d", ["1899) a", "1900. b", "2099. c", "2100) d"]],
    ["a date with an empty box", "2025. 3. 14. [ ] a", ["2025. 3. 14. [ ] a"]],
    ["short dates", "12. 22. a\n12. 23. b", ["12) 22. a", "12) 23. b"]],
    ["a short year", "25. 3. 14. a", ["25) 3. 14. a"]],
    ["short dates in numbered items", "1. 12. 22. a\n2. 12. 23. b", ["1) 12. 22. a", "2) 12. 23. b"]],
    ["a number with a bracket", "2025) 3) a", ["2025) 3) a"]],
  ])("reads %s as typed", (_, text, lines) => {
    expect(drawn(show(text))).toEqual(lines);
    expect(drawn(show(text, true))).toEqual(lines);
  });

  it("keeps bold, links and code after a date, and draws a file there as a plain link", () => {
    const item = show("2025. 3. 14. **bold** `code` [site](https://example.com) example.org").querySelector("li")!;
    expect(item.textContent).toBe("2025. 3. 14. bold code site example.org");
    expect([...item.children].map((child) => child.tagName)).toEqual(["STRONG", "CODE", "A", "A"]);
    expect(show("2025. 3. 14. [plan.pdf](plan.pdf)").querySelector("li")!.textContent).toBe("2025. 3. 14. plan.pdf");
  });

  it("keeps what belongs to a date under it", () => {
    const host = show("2025. 3. 14. a\n      - bullet\n\n      More words.\n\n      ~~~\n      1. code\n      ~~~\n2025. 4. 2. b");
    expect(drawn(host)).toEqual(["2025. 3. 14. a", "• bullet", "2025. 4. 2. b"]);
    const [first] = host.querySelectorAll(".chat-md > ol > li");
    expect([...first.children].map((child) => child.tagName)).toEqual(["P", "UL", "P", "DIV"]);
    expect(first.querySelector("pre")!.textContent).toBe("1. code");
  });

  it.each([
    ["1. a\n2. b"], ["- a\n- b\n  - c"], ["11. a\n12. b"], ["1. a\n1. b\n1. c"], ["- 1. a\n  2. b"], ["1. 1. a\n   2. b\n2. c"], ["- 1. a"],
    ["1. a\n\n   more\n\n2. b"], ["1. [ ] a\n2. [x] b"], ["`2025. 3. 14.` a"], ["2025.3.14. a"], ["Words\n2025. 3. 14. a"], ["| a |\n|---|\n| 2025. 3. 14. |"],
    ["1.\n   12. a"],
  ])("draws %j as before", (text) => {
    expect(show(text).innerHTML).toMatchSnapshot();
  });

  it.each(["1. a\n2. b", "# Title\n\n1. **a**\n2. b", "2025. 3. 14. a\n2025. 4. 2. b"])("draws %j the same behind an invisible byte order mark", (text) => {
    expect(show(`\uFEFF${text}`).innerHTML).toBe(show(text).innerHTML);
  });

  it("leaves dates in a code block alone", () => {
    const host = show("~~~\n2025. 3. 14. a\n12. 22. b\n~~~");
    expect(host.querySelector("pre")!.textContent).toBe("2025. 3. 14. a\n12. 22. b");
    expect(host.querySelector("li")).toBeNull();
  });

  it.each([
    ["live", "English", "Log:\n\n3. 2025. 3. 14. Paid\n\nThen:\n\n2025. 3. 14. Sent\n2025. 4. 2. Called\n\nPlan:\n\n12. 22. Meet\n12. 23. Show"],
    ["live", "Korean", "기록:\n\n3. 2025. 3. 14. 입금\n\n경과:\n\n2025. 3. 14. 송금\n2025. 4. 2. 통화\n\n일정:\n\n12. 22. 회의\n12. 23. 발표"],
    ["paragraphs", "English", "Log:\n\n3. 2025. 3. 14. Paid\n\nThen:\n\n2025. 3. 14. Sent\n2025. 4. 2. Called\n\nPlan:\n\n12. 22. Meet\n12. 23. Show"],
    ["paragraphs", "Korean", "기록:\n\n3. 2025. 3. 14. 입금\n\n경과:\n\n2025. 3. 14. 송금\n2025. 4. 2. 통화\n\n일정:\n\n12. 22. 회의\n12. 23. 발표"],
  ])("types out with %s replies in %s without a year as a number or a list inside a list", async (style, _, text) => {
    localStorage.setItem("omb-reply-style", style);
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      for (let at = 1; at <= text.length; at++) {
        await act(async () => root.render(createElement(ChatMarkdown, { text: text.slice(0, at), streaming: true })));
        expect.soft(drawn(host).filter((line) => /^\d{4}\)/.test(line)), text.slice(0, at)).toEqual([]);
        expect.soft(host.querySelectorAll("li li"), text.slice(0, at)).toHaveLength(0);
      }
      await act(async () => root.render(createElement(ChatMarkdown, { text })));
      const blocks = (md: Element) => [...md.querySelector(".chat-md")!.children].map((block) => block.outerHTML);
      expect(blocks(host)).toEqual(blocks(show(text)));
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("ChatMarkdown paragraphs", () => {
  it.each([
    ["English dates", "2025. 3. 14. Sent\n2025. 4. 2. Called\n1. Wait"],
    ["Korean dates", "2025. 3. 14. 송금\n2025. 4. 2. 통화\n1. 대기"],
    ["English dates in a list", "3. 2025. 3. 14. Paid\n4. 12. 22. Meet"],
    ["Korean dates in a list", "3. 2025. 3. 14. 입금\n4. 12. 22. 회의"],
    ["English loose list", "1. First step\n\n   More detail.\n\n2. Second step"],
    ["Korean loose list", "1. 첫 번째 단계\n\n   추가 설명.\n\n2. 두 번째 단계"],
    ["English nested list", "- First\n\n  - Nested\n\n    More detail.\n\n- Second"],
    ["Korean nested list", "- 첫 번째\n\n  - 하위 항목\n\n    추가 설명.\n\n- 두 번째"],
    ["English quote", "> First paragraph\n>\n> Second paragraph"],
    ["Korean quote", "> 첫 번째 문단\n>\n> 두 번째 문단"],
    ["English list fence", "1. Run:\n\n   ```sh\n   echo first\n\n   echo second\n   ```\n\n   Then continue.\n\n2. Finish"],
    ["Korean list fence", "1. 실행:\n\n   ```sh\n   echo 처음\n\n   echo 다음\n   ```\n\n   계속 진행.\n\n2. 완료"],
    ["English indented code", "    first\n\n    second"],
    ["Korean indented code", "    처음\n\n    다음"],
    ["English reference", "See [docs][d].\n\n[d]: https://example.com"],
    ["Korean reference", "[문서][d]를 보세요.\n\n[d]: https://example.com"],
  ])("renders %s like history while staged and after settling", async (_, text) => {
    localStorage.setItem("omb-reply-style", "paragraphs");
    const host = document.createElement("div");
    const history = document.createElement("div");
    const root = createRoot(host);
    const historyRoot = createRoot(history);
    try {
      await act(async () => historyRoot.render(createElement(ChatMarkdown, { text })));
      await act(async () => root.render(createElement(ChatMarkdown, { text, streaming: true, whole: text.length })));
      expect(host.innerHTML).toBe(history.innerHTML);
      const settled = `Intro.\n\n${text}\n\nDone.`;
      await act(async () => historyRoot.render(createElement(ChatMarkdown, { text: settled })));
      await act(async () => root.render(createElement(ChatMarkdown, { text: settled })));
      expect(host.innerHTML).toBe(history.innerHTML);
    } finally {
      await act(async () => { root.unmount(); historyRoot.unmount(); });
    }
  });
});

describe("bot reply look", () => {
  const text = [
    "Yes, it fits.", "", "## What you get", "", "- **Speed:** fast.", "- **Cost:** low.", "", "1. One", "2. Two", "",
    "| a | b |", "|---|---|", "| **1** | 2 |", "", "See [**docs**](https://example.com).",
  ].join("\n");
  const render = (reply: boolean) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text, reply }));
    return host;
  };
  const classes = (host: HTMLElement, selector: string) => [...host.querySelectorAll(selector)].map((node) => node.className);

  it("spaces blocks, list items and headings apart with accent markers and firm bold", () => {
    const host = render(true);
    expect(host.querySelector(".chat-md")!.className).toContain("[&>*+*]:mt-3.5");
    expect(host.querySelector(".chat-md")!.className).not.toContain("[&>*+*]:mt-2");
    for (const list of classes(host, "ul, ol")) expect(list.split(" ")).toEqual(expect.arrayContaining(["space-y-2", "leading-[1.65]", "marker:text-accent-text"]));
    expect(classes(host, "p")).toEqual(["leading-[1.65]", "leading-[1.65]"]);
    const heading = host.querySelector(".chat-md > div")!.className.split(" ");
    expect(heading).toEqual(expect.arrayContaining(["font-semibold", "text-ink", "[.chat-md>*+&]:mt-5", "text-[1.18em]"]));
    for (const bold of classes(host, "strong")) expect(bold).toBe("font-semibold text-ink [a_&]:text-current");
  });

  it("keeps the compact look off a bot reply, in the terminal skins and for tables", () => {
    const compact = render(false);
    expect(compact.querySelector(".chat-md")!.className).toContain("[&>*+*]:mt-2");
    expect(classes(compact, "ul, ol")).toEqual(["list-disc space-y-1 pl-5", "list-decimal space-y-1 pl-5"]);
    expect(classes(compact, "p, strong")).toEqual(Array(6).fill(""));
    expect(compact.querySelector(".chat-md > div")!.className).toBe("mt-2 text-[15.5px] font-semibold");
    const tables = (host: HTMLElement) => host.querySelector("table")!.parentElement!.outerHTML.replace(/<strong[^>]*>/g, "<strong>");
    expect(tables(render(true))).toBe(tables(compact));
    applySkin("terminal");
    try {
      expect(render(true).innerHTML).toBe(compact.innerHTML);
    } finally {
      applySkin("precision");
    }
  });

  it("switches one mounted message between compact and roomy without changing its hook order", () => {
    const host = document.createElement("div");
    const root: Root = createRoot(host);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      act(() => root.render(createElement(ChatMarkdown, { text, reply: false })));
      act(() => root.render(createElement(ChatMarkdown, { text, reply: true })));
      expect(host.querySelector(".chat-md")!.className).toContain("[&>*+*]:mt-3.5");
      expect(errors.mock.calls.flat().join(" ")).not.toMatch(/order of Hooks|more hooks/i);
    } finally {
      act(() => root.unmount());
      errors.mockRestore();
    }
  });
});

// whitespace between blocks aside
const markup = (text: string) =>
  renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm] }, text)).replace(/\s*(<[^>]+>)\s*/g, "$1");

const SPLITS: Array<[name: string, text: string, blocks: number]> = [
  ["a loose list", "Steps:\n\n1. First\n\n   More on first.\n\n2. Second\n\nDone.", 2],
  ["a fence with blank lines", "- a\n- b\n\n```js\nconst x = 1;\n\nconst y = 2;\n```\n\nAfter the code.", 3],
  ["a fence in a list item", "1. Install:\n   ```sh\n   npm i\n\n   npm test\n   ```\n\nThat's it.", 2],
  ["a closing fence outside its list", "1. Run:\n   ```sh\n   npm i\n```\n\nNot code?\n\nStill?", 1],
  ["an HTML block", "Intro\n\n<details>\n\nHidden\n\n</details>\n\nOutro", 2],
  ["a reference link", "See [the docs][d].\n\nMore.\n\n[d]: https://example.com", 1],
  ["headings, tables and quotes", "# Title\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n> quote\n\n> another\n\n***\n\nEnd", 6],
  ["indented code", "Para\n\n    code line\n\n    more code\n\nAfter", 2],
];

describe("streaming blocks", () => {
  it("leaves finished blocks untouched as a reply grows", () => {
    const settled = Array.from({ length: 30 }, (_, i) => `Paragraph ${i} with **bold** words.`).join("\n\n");
    const before = streamBlocks(`${settled}\n\nThe tail`);
    const after = streamBlocks(`${settled}\n\nThe tail grows`);
    expect(before).toHaveLength(31);
    expect(after.slice(0, -1)).toEqual(before.slice(0, -1));
    expect(after.at(-1)).toBe("The tail grows");
  });

  it.each(SPLITS)("splits %s only where each block renders as in the whole reply", (_, text, blocks) => {
    const split = streamBlocks(text);
    expect(split).toHaveLength(blocks);
    expect(split.join("")).toBe(text);
    expect(split.map(markup).join("")).toBe(markup(text));
  });
});

describe("streaming tail", () => {
  it.each([
    ["First I will **check the con", "First I will **check the con**"],
    ["make sure the `stag", "make sure the `stag`"],
    ["**bold `code", "**bold `code`**"],
    ["**check the config*", "**check the config**"],
    ["clean. Then **", "clean. Then "],
    ["the `staging` branch `", "the `staging` branch "],
    ["Done.\n\n- ", "Done.\n\n"],
    ["Done.\n2.", "Done.\n"],
    ["- **Run", "- **Run**"],
  ])("paints %j as %j", (tail, painted) => {
    expect(settleStreamTail(tail)).toBe(painted);
  });

  it.each([
    "First I will **check the config** and",
    "the `staging` branch",
    "- Check the env",
    "5 * 3 is fifteen",
    "an escaped \\*star",
    "```bash\necho `date` **",
    "Use *.ts files in the build",
    "2*3 equals six",
    "glob **/*.md",
    "use *args and **kwar",
    "Use `a*`",
    "Use `a*` and",
    "1",
    "42",
    "2026",
    "Done.\n2026",
    "Keep \\*",
    "type \\`",
    "````md\n```\n**not closed",
    "~~~\n```\n**not closed",
    "    indented **code",
    "\t**tabbed",
    "**first\nsecond",
    "See [clip.mp",
    "See [clip.mp4]",
    "See [clip.mp4](C:\\a.mp4)",
    "See [clip.mp4](C:\\a.mp4) and",
    "type [x]( to start",
    "type \"[x](\" to start",
    "a [x](foo bar",
    "a [x](foo\n",
    "a [x](<b <c",
    "take a[0] (the first",
    "an escaped \\[x](foo",
    "[x\\](foo",
    "run `[x](foo`",
    "as noted[^1](see",
    "[a [b](c) d](e",
  ])("leaves %j alone", (tail) => {
    expect(settleStreamTail(tail)).toBe(tail);
  });

  const drawn = (text: string, streaming = true) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text, streaming }));
    return host.querySelector(".chat-md")!;
  };

  it.each([
    ["See [clip.mp4](", "See clip.mp4"],
    ["See [clip.mp4](C:\\Users\\sam\\Videos\\cl", "See clip.mp4"],
    ["See [clip.mp4](<C:\\My Files\\cl", "See clip.mp4"],
    ["See [clip.mp4](<C:\\My Files\\clip (1).mp4>", "See clip.mp4"],
    ["See [the docs](https://example.com/a_(b)", "See the docs"],
    ["See [the docs](https://example.com \"The do", "See the docs"],
    ["See ![a cat](C:\\Pictures\\ca", "See a cat"],
    ["Look!![a cat](C:\\Pictures\\ca", "Look!a cat"],
    ["[![a cat](cat.png)](https://exa", "![a cat](cat.png)"],
    ["[one](a.md) and [two](b.m", "[one](a.md) and two"],
    ["- [clip.mp4](C:\\Us", "- clip.mp4"],
    ["- Files\n    - [clip.mp4](C:\\Us", "- Files\n    - clip.mp4"],
    ["> [clip.mp4](C:\\Us", "> clip.mp4"],
    ["| a | b |\n|---|---|\n| 1 | [clip.mp4](C:\\Us", "| a | b |\n|---|---|\n| 1 | clip.mp4"],
    ["**see [clip.mp4](C:\\Us", "**see clip.mp4**"],
    ["**[clip.mp4](C:\\Us", "**clip.mp4**"],
    ["**[clip.mp4](C:\\a.mp4) and", "**[clip.mp4](C:\\a.mp4) and**"],
    ["[**clip**](C:\\Us", "**clip**"],
    ["[`clip.mp4`](C:\\Us", "`clip.mp4`"],
    ["```js\na\n```\n[clip.mp4](C:\\Us", "```js\na\n```\nclip.mp4"],
    ["See [this\npage](https://exa", "See this\npage"],
    ["See [the docs](\n  https://exa", "See the docs"],
    ["See [the docs](\r\nhttps://exa", "See the docs"],
    ["See [the docs](https://example.com\n\"The\ndo", "See the docs"],
    ["> See [the docs](\n> https://exa", "> See the docs"],
    ["- See [the docs](https://example.com\n  'The do", "- See the docs"],
    ["**see [the docs](\nhttps://exa", "**see the docs**"],
    ["See [the docs](https://example.com (The do", "See the docs"],
    ["See [the docs](https://example.com \"The docs\"", "See the docs"],
    ["See [the docs](https://example.com ", "See the docs"],
    ["See [clip.mp4](C:\\Users\\", "See clip.mp4"],
    ["See [clip.mp4](<C:\\My Files\\", "See clip.mp4"],
    ["See [clip.mp4](\\\\nas\\", "See clip.mp4"],
    ["See [the docs](a_((b", "See the docs"],
    ["Note[^1].\n\n[^1]: See [the docs](https://exa", "Note[^1].\n\n[^1]: See the docs"],
    ["## See [the docs](https://exa", "## See the docs"],
    ["**[![a cat](cat.png)](https://exa", "**![a cat](cat.png)**"],
    ["**[one](a.md) and [two](b.m", "**[one](a.md) and two**"],
  ])("draws %j like %j", (tail, same) => {
    expect(drawn(tail).innerHTML.replace(/<span class="inline-block[^>]*>(.*?)<\/span>/g, "$1")).toBe(drawn(same).innerHTML);
  });

  it.each([
    "[ref]: `https://example.org`[x](ab",
    "[ref]: https://example.org/guide[en](docs",
    "Read [ref]\n\n[ref]: <guide> (see [a](doc",
    "[ref]: **word**[x](draft",
    "| Name | Owner |\n|---|---|\n|[log](draft|[Mira](https://example.org/team)|",
    "| Name | Owner |\n|---|---|\n|[log](draft|Mira|",
    "> | a | b |\r\n> |---|---|\r\n> |[x](a|done|",
    "| a | b |\n|---|---|\n|[a|b](foo",
    "-     first\n\n      **[job](abc",
    "- ```md\n  [x](foo",
    "<div>\n**[x](a.md) b",
    "- ```md\n  **[x](a.md) b",
    "www.example.com/docs/[read](more",
    "https://example.org/a_[[clip](draft",
    "type [x](foo bar",
    "**[x](foo bar",
    "a [x](<b <c",
    "- a [x](\n\n  b",
    "~~~~[title](https://example.org/path",
  ])("draws %j as the finished reply does", (text) => {
    expect(drawn(text).innerHTML).toBe(drawn(text, false).innerHTML);
  });

  it("keeps every earlier address while the last link is being written", () => {
    const before = "[Read](https://example.org/guide#a) and ![b](https://example.org/b.png) and [c.md](C:\\c.md) and ";
    const addresses = (text: string) => [...drawn(text).querySelectorAll("a, img, [data-file-link]")].map((el) => el.getAttribute("href") ?? el.getAttribute("src") ?? el.getAttribute("title"));
    expect(addresses(before)).toEqual(["https://example.org/guide#a", "https://example.org/b.png", "C:\\c.md"]);
    for (const target of ["", "h", "https://example.org/guide#a", "C:\\c.md"]) expect(addresses(`${before}[more](${target}`)).toEqual(addresses(before));
  });

  it.each([
    "```md\n[x](foo",
    "- ```md\n  [x](foo",
    "- Files\n  - Run:\n    ```md\n    - [x](foo",
    "> ```md\n> [x](foo",
    "```md\n- a\n\n      ```\n[x](foo",
    "    [x](foo",
    "Run:\n\n    - [x](foo",
    "- a\n\n      - [x](foo",
    ">     [x](foo",
    "```md\n[x](foo \ud83d",
  ])("shows the code in %j as the bot wrote it", (text) => {
    const shown = (streaming: boolean) => {
      const host = document.createElement("div");
      host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text, streaming }));
      return host.querySelector("pre")!.textContent;
    };
    expect(shown(true)).toBe(shown(false));
    expect(shown(true)).toContain(text.slice(text.indexOf("[x](foo")));
  });

  it("never paints styling the settled reply does not have", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const reply = "Use *.ts files, 2*3 equals six, glob **/*.md and `a*` here.\n\n2026\n\n```js\nconst x = 2 * 3; // **not bold**\n```\n\n    indented **code\n\nThen **check the config** and `staging`, then *done*.";
    const styled = () => [...host.querySelectorAll(".chat-md :is(em, strong, code)")].map((el) => [el.tagName, el.textContent ?? ""] as const);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text: reply, streaming: false })));
      await vi.waitFor(() => expect(host.querySelector("pre.text-ink")).toBeNull());
      const settled = styled();
      for (let at = 1; at <= reply.length; at++) {
        await act(async () => root.render(createElement(ChatMarkdown, { text: reply.slice(0, at), streaming: true })));
        for (const [tag, text] of styled()) {
          expect.soft(settled.some(([t, full]) => t === tag && full.startsWith(text)), `${tag} ${JSON.stringify(text)} at ${at}`).toBe(true);
        }
      }
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  const LINKS = [
    ["a file", "Here is the clip: [clip.mp4](C:\\Users\\sam\\Videos\\clip.mp4) as asked."],
    ["angle brackets", "Here is [clip.mp4](<C:\\My Files\\clip (1).mp4>) as asked."],
    ["a web link", "Read [the docs](https://example.com/Videos/a_(b) \"Videos\") first."],
    ["a web link named by its address", "Read [example.com](https://example.com/Videos/a) first."],
    ["a file picture", "Look: ![a cat](C:\\Users\\sam\\Videos\\cat.png) there."],
    ["a picture after a shout", "Look!![a cat](https://example.com/Videos/cat.png) there."],
    ["a web picture", "Look: ![a cat](https://example.com/Videos/cat.png) there."],
    ["a list", "- One\n- [clip.mp4](C:\\Users\\sam\\Videos\\clip.mp4)\n    - [b.mp4](C:\\Users\\sam\\Videos\\b.mp4)"],
    ["a quote", "> See [clip.mp4](C:\\Users\\sam\\Videos\\clip.mp4) there"],
    ["a table", "| a | b |\n|---|---|\n| 1 | [clip.mp4](C:\\Users\\sam\\Videos\\clip.mp4) |"],
    ["bold", "**[clip.mp4](C:\\Users\\sam\\Videos\\clip.mp4)** and **see [b.mp4](C:\\Users\\sam\\Videos\\b.mp4)**"],
  ] as const;
  const history = (text: string) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    return host.querySelector(".chat-md")!.innerHTML;
  };

  it.each(LINKS)("shows only the name while the target of %s is being written", async (_, reply) => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      for (let at = 1; at <= reply.length; at++) {
        const text = reply.slice(0, at);
        await act(async () => root.render(createElement(ChatMarkdown, { text, streaming: true })));
        const md = host.querySelector(".chat-md")!;
        expect.soft(md.textContent, text).not.toMatch(/\]\(|Users|My Files|https|Videos/);
        const half = /!?\[([^\]]+)\]\((?:<[^>]*>?|(?:[^()]|\([^()]*\))*)$/.exec(text);
        if (!half) continue;
        expect.soft(md.textContent!.trimEnd().endsWith(half[1]), text).toBe(true);
        const drawn = [...md.querySelectorAll("a, [data-file-link], img")].length;
        expect.soft(drawn, text).toBe(text.slice(0, half.index).match(/\]\(/g)?.length ?? 0);
      }
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it.each([
    ...LINKS.map(([, reply]) => reply.slice(0, reply.lastIndexOf("](") + 9)),
    "Type [x](", "a [x](foo", "as noted[^1](see", "use `[x](", "```md\n[x](foo", "**see [x](foo",
  ])("shows a reply that ends as %j the way history shows it", async (text) => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text, streaming: true })));
      await act(async () => root.render(createElement(ChatMarkdown, { text, streaming: false })));
      await vi.waitFor(() => expect(host.querySelector("pre.text-ink")).toBeNull());
      if (!text.startsWith("```")) expect(host.querySelector(".chat-md")!.innerHTML).toBe(history(text));
      else expect(host.querySelector(".chat-md")!.textContent).toContain("[x](foo");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("keeps the name of a file link in a box of its own, as the link's button will, and a web link's in the line", () => {
    const box = (text: string, localLinks = true, baseDir?: string) => {
      const host = document.createElement("div");
      host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text, streaming: true, localLinks, baseDir }));
      expect(host.textContent).toBe("See the long name");
      return host.querySelector("p > span")?.className ?? null;
    };
    for (const target of ["C:", "C:\\Us", "<C:\\My Fi", "file:", "file:///C:/a", "/tmp/a"]) expect(box(`See [the long name](${target}`), target).toContain("inline-block");
    for (const target of ["C", "C:", "C:\\Us", "notes.t", "./notes.t", "docs/../notes.t"]) expect(box(`See [the long name](${target}`, true, "C:\\Review"), target).toContain("inline-block");
    for (const target of ["", "h", "https", "http://exa", "<https://exa", "mailto:a", "#top", "C", "n", "file"]) expect(box(`See [the long name](${target}`), target).toBeNull();
    expect(box("See [the long name](C:\\Us", false)).toBeNull();
    // These lead to no file, so the finished reply shows them in the line too.
    for (const target of ["notes.t", "docs/notes.md"]) expect(box(`See [the long name](${target}`), target).toBeNull();
    for (const target of [".", "..", "%2", "%2e%", "../notes.md", "docs/../../notes.md"]) expect(box(`See [the long name](${target}`, true, "C:\\Review"), target).toBeNull();
  });

  it("keeps every word of a reply that is over when the reply style changes", async () => {
    const text = "<user1>Read</user1> [guidance](https://example.org/draft";
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const words = async (whole: number) => {
      await act(async () => root.render(createElement(ChatMarkdown, { text, streaming: true, whole })));
      return host.querySelector(".chat-md")!.textContent;
    };
    try {
      localStorage.setItem("omb-reply-style", "paragraphs");
      expect(await words(text.length)).toBe("Read [guidance](https://example.org/draft");
      localStorage.setItem("omb-reply-style", "live");
      await act(async () => void window.dispatchEvent(new Event("storage")));
      expect(host.querySelector(".chat-md")!.textContent).toBe("Read [guidance](https://example.org/draft");
      expect(await words(text.length - 1)).toBe("Read guidance");
      expect(await words(0)).toBe("Read guidance");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it.each(["![](https://example.org/preview.png", "![ ](https://example.org/preview.png", "[](https://example.org/preview"])("leaves the file before %s a plain link while it is being written", (next) => {
    Object.defineProperty(window, "ogb", { configurable: true, value: {} });
    try {
      for (let at = 1; at <= next.length; at++) {
        const host = document.createElement("div");
        const text = "[Download](C:\\Review\\graph.png) " + next.slice(0, at);
        host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text, streaming: true, threadId: "t1", baseDir: "C:\\Review" }));
        expect(host.querySelector("[data-file-link]")?.textContent, text).toBe("Download");
        expect(host.querySelector("[data-show-card], img"), text).toBeNull();
        if (text.includes("](h")) expect(host.textContent!.trim(), text).toBe("Download");
      }
    } finally {
      Reflect.deleteProperty(window, "ogb");
    }
  });

  it.each(["https://example.org/draft", "C:\\Review\\draft.md", "draft/next.md", "../draft/next.md", "file:///C:/Review/draft.md"])("keeps %s out of the page while it is being written", (target) => {
    for (const open of ["[guide](", "![guide](", "**[guide](<"]) for (let at = 2; at <= target.length; at++) {
      const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: open + target.slice(0, at), streaming: true, baseDir: "C:\\Review" }));
      expect(html, open + target.slice(0, at)).not.toMatch(/data-|href|src|title|\/\/|Review|draft|example/);
    }
  });

  it.each([
    ["a list item", "-     [clip.mp4](C:\\Users\\sam\\cl"],
    ["a numbered item", "1.     [clip.mp4](C:\\Users\\sam\\cl"],
    ["a list item after a tab", "-\t\t[clip.mp4](C:\\Users\\sam\\cl"],
    ["a numbered item after a tab", "1.\t\t[clip.mp4](C:\\Users\\sam\\cl"],
    ["a list inside a list", "- Files\n  -     [clip.mp4](C:\\Users\\sam\\cl"],
    ["a list on a list's line", "- 1.     [clip.mp4](C:\\Users\\sam\\cl"],
    ["the next line of a list item's code", "-     first\n\n      [clip.mp4](C:\\Users\\sam\\cl"],
    ["a list in a quote", "> -     [clip.mp4](C:\\Users\\sam\\cl"],
    ["a quote in a list", "- > Run\n  >\n  >     [clip.mp4](C:\\Users\\sam\\cl"],
    ["a fence after one its list item ended", "- ```\n  a\n```\n[clip.mp4](C:\\Users\\sam\\cl"],
    ["a list after an empty list mark in a quote", "-\n> -\n\n    1. [clip.mp4](C:\\Users\\sam\\cl"],
    ["a numbered item under a heading", "# Head\n2.     [clip.mp4](C:\\Users\\sam\\cl"],
    ["a line that leaves its list item", "1.   # Head\n    [clip.mp4](C:\\Users\\sam\\cl"],
    ["a line after an empty list item and a blank one", "-\n\n    [clip.mp4](C:\\Users\\sam\\cl"],
    ["a fence under a number that starts no list", "Text\n10) ````\n````\n[clip.mp4](C:\\Users\\sam\\cl"],
    ["a fence under a list item's unindented second line", "- Files\nmore\n    ```\n   * [clip.mp4](C:\\Users\\sam\\cl"],
    ["a list after an empty footnote", "        a\n2. [^1]: \n2.     <br>\n        \n\t[clip.mp4](C:\\Users\\sam\\cl"],
    ["a fence in a footnote", "See[^1].\n\n[^1]: ```\n    [clip.mp4](C:\\Users\\sam\\cl"],
  ])("leaves code in %s as the bot writes it", (_, text) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text, streaming: true }));
    expect(host.querySelector("pre")).not.toBeNull();
    expect(host.textContent).toContain("[clip.mp4](C:\\Users\\sam\\cl");
    expect(host.textContent).not.toContain("orbit-writing");
  });

  it.each(["<details>\n", "<div>\n<b>Files</b>\n", "<!-- a\n\n", "- <details>\n  ", "- - -\n-\n    <!-- a\n   > "])("leaves a link inside the HTML of %j as the bot writes it", (html) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text: `${html}[clip.mp4](C:\\Users\\sam\\cl`, streaming: true }));
    expect(host.textContent).toContain("[clip.mp4](C:\\Users\\sam\\cl");
    expect(host.textContent).not.toContain("orbit-writing");
  });

  it.each(["https://example.com/", "www.example.com", "See **https://example.com/a)", "https://example.com/`x`"])("leaves brackets that touch the address %s as the bot writes them", (address) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text: `${address}[clip.mp4](C:\\Users\\sam\\cl`, streaming: true }));
    expect(host.textContent).toContain("[clip.mp4](C:\\Users\\sam\\cl");
    expect(host.textContent).not.toContain("orbit-writing");
  });

  it.each(["[1]: ", "Files\n\n[1]: ", "> [1]: ", "[1]: https://example.com (see "])("keeps the line of a link after %j on screen", (before) => {
    const shown = (streaming: boolean) => {
      const host = document.createElement("div");
      host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text: `${before}[clip.mp4](C:\\Users\\sam\\cl`, streaming }));
      return host.textContent;
    };
    expect(shown(true)).toBe(shown(false));
  });

  it("shows no stand-in when the name after an address holds code", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: "https://example.com/[cut `a`](C:\\Users\\sam\\cl", streaming: true }));
    expect(html).not.toContain("orbit-writing");
  });

  it("shows no stand-in when a table splits the name of a link", () => {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: "| A | B |\n|---|---|\n| [cut|clip.mp4](C:\\Users\\sam\\cl", streaming: true }));
    expect(html).not.toContain("orbit-writing");
  });

  it.each(["Files\n    ", "Set <!x to ", "Set <!x\nto ", "[a](https://example.com/)", "<https://example.com/>", "`https://example.com/`", "https://example.com/ "])("shows only the name of a link right after %s", (before) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text: `${before}[clip.mp4](C:\\Users\\sam\\cl`, streaming: true }));
    expect(host.textContent).toMatch(/clip\.mp4$/);
  });

  it("rewrites only the growing block, however long the reply", () => {
    const work = (paragraphs: number) => {
      const text = "See [a](https://example.com/a) now.\n\n".repeat(paragraphs) + "See [clip.mp4](C:\\Users\\sam\\cl";
      return { read: streamBlocks(text).at(-1), painted: drawn(text).lastElementChild!.textContent };
    };
    expect(work(400)).toEqual(work(2));
    expect(work(2).painted).toBe("See clip.mp4");
  });

  it("never shows a raw marker or an empty bullet while a reply types out", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const reply = "First I will **check the config** and make sure the `staging` branch is clean.\n\n- Check the environment\n- Run the build";
    try {
      for (let at = 1; at <= reply.length; at++) {
        await act(async () => root.render(createElement(ChatMarkdown, { text: reply.slice(0, at), streaming: true })));
        const md = host.querySelector(".chat-md")!;
        expect.soft(md.textContent, reply.slice(0, at)).not.toMatch(/[*`]/);
        expect.soft([...md.querySelectorAll("li")].filter((li) => !li.textContent?.trim()), reply.slice(0, at)).toHaveLength(0);
      }
      await act(async () => root.render(createElement(ChatMarkdown, { text: reply, streaming: false })));
      expect(host.querySelector(".chat-md strong")?.textContent).toBe("check the config");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("ChatMarkdown first paragraph", () => {
  it("shows only what the finished paragraph shows, one character at a time", async () => {
    localStorage.setItem("omb-reply-style", "paragraphs");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const reply = "See [the docs](https://example.com/a_b) and ![cat](cat.png) for ~~old~~ _new_ steps, use `my_var` or **bold** <b>tag</b> now.";
    const rendered = async (text: string, streaming: boolean) => {
      await act(async () => root.render(createElement(ChatMarkdown, { text, streaming, whole: 0 })));
      return host.querySelector(".chat-md")?.textContent ?? "";
    };
    try {
      const final = await rendered(reply, false);
      for (let at = 1; at <= reply.length; at++) {
        const partial = await rendered(reply.slice(0, at), true);
        expect.soft(final.startsWith(partial), `${JSON.stringify(reply.slice(0, at))} -> ${JSON.stringify(partial)}`).toBe(true);
      }
    } finally {
      await act(async () => root.unmount());
      host.remove();
      localStorage.setItem("omb-reply-style", "live");
    }
  });
});

describe("ChatMarkdown stray user tags", () => {
  it("renders a stored row with raw tags clean and keeps code literal", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { streaming: true, text: "<user1>Got it</user1> use `<user2>`\n\n```\n<user3>x</user3>\n```" })));
      const text = host.querySelector(".chat-md")?.textContent ?? "";
      expect(text).toContain("Got it use <user2>");
      expect(text).toContain("<user3>x</user3>");
      expect(text).not.toContain("<user1>");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("relative file links", () => {
  it.each(["precision", "tui", "ledger"] as const)("does not measure file-only lines in %s", async (skin) => {
    applySkin(skin);
    const measure = vi.spyOn(HTMLElement.prototype, "toggleAttribute");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text: "[a](/tmp/a.ts)", streaming: true })));
      await act(async () => root.render(createElement(ChatMarkdown, { text: "[a](/tmp/a.ts) more", streaming: true })));
      expect(measure.mock.calls.filter(([name]) => name === "data-file-line")).toHaveLength(0);
      expect(host.querySelector("[data-file-line]")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      measure.mockRestore();
      applySkin("precision");
    }
  });

  it("updates a Terminal file line when only sibling text streams in", async () => {
    applySkin("terminal");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text: "[a](/tmp/a.ts)", streaming: true })));
      const link = host.querySelector("[data-file-link]")!;
      expect(link.hasAttribute("data-file-line")).toBe(true);
      await act(async () => root.render(createElement(ChatMarkdown, { text: "[a](/tmp/a.ts) more", streaming: true })));
      expect(host.querySelector("[data-file-link]")).toBe(link);
      expect(link.hasAttribute("data-file-line")).toBe(false);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      applySkin("precision");
    }
  });

  it("measures a file line only when its Terminal text or skin changes", async () => {
    applySkin("terminal");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      const props = { text: "[a](/tmp/a.ts)", streaming: true };
      await act(async () => root.render(createElement(ChatMarkdown, props)));
      const link = host.querySelector("[data-file-link]")!;
      const measure = vi.spyOn(link, "toggleAttribute");
      await act(async () => root.render(createElement(ChatMarkdown, { ...props, streaming: false })));
      expect(measure).not.toHaveBeenCalled();
      await act(async () => applySkin("precision"));
      expect(link.hasAttribute("data-file-line")).toBe(false);
      await act(async () => applySkin("terminal"));
      expect(host.querySelector("[data-file-link]")).toBe(link);
      expect(link.hasAttribute("data-file-line")).toBe(true);
      measure.mockRestore();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      applySkin("precision");
    }
  });

  it("resolves against a Windows base", () => {
    const base = "C:\\Users\\me\\proj";
    expect(resolveRelativePath("reps.py", base)).toBe("C:\\Users\\me\\proj\\reps.py");
    expect(resolveRelativePath("src/app.py", base)).toBe("C:\\Users\\me\\proj\\src\\app.py");
    expect(resolveRelativePath("./notes.md", base)).toBe("C:\\Users\\me\\proj\\notes.md");
    expect(resolveRelativePath("src\\..\\x.txt", base)).toBe("C:\\Users\\me\\proj\\x.txt");
    expect(resolveRelativePath("..\\x.txt", base)).toBeNull();
    expect(resolveRelativePath("../../../../x.txt", "C:/proj/")).toBeNull();
  });

  it("resolves against a POSIX base", () => {
    expect(resolveRelativePath("reps.py", "/home/me/proj")).toBe("/home/me/proj/reps.py");
    expect(resolveRelativePath("a/../b/./c.txt", "/home/me/proj/")).toBe("/home/me/proj/b/c.txt");
    expect(resolveRelativePath("..\\x.txt", "/home/me/proj")).toBeNull();
    expect(resolveRelativePath("../../../../x.txt", "/home/me")).toBeNull();
  });

  it("refuses a link that climbs out of the bot's folder", () => {
    const base = "C:\\Users\\audit\\.orbit\\workspaces\\bot-a";
    expect(resolveRelativePath("%2e%2e/bot-b/private.txt", base)).toBeNull();
    expect(resolveRelativePath("docs/%2E%2E/%2e%2e/bot-b/private.txt", base)).toBeNull();
    expect(resolveRelativePath("docs/%2e%2e/report.md", base)).toBe(`${base}\\report.md`);
  });

  it("decodes escapes and drops a fragment or query", () => {
    expect(resolveRelativePath("my%20file.py#L3", "/p")).toBe("/p/my file.py");
    expect(resolveRelativePath("a.py?x=1", "/p")).toBe("/p/a.py");
    expect(resolveRelativePath("100%.txt", "/p")).toBe("/p/100%.txt");
  });

  it("has nothing to open without a usable base or for #anchor and ?query", () => {
    expect(resolveRelativePath("reps.py")).toBeNull();
    expect(resolveRelativePath("reps.py", null)).toBeNull();
    expect(resolveRelativePath("reps.py", "relative/dir")).toBeNull();
    expect(resolveRelativePath("#top", "/p")).toBeNull();
    expect(resolveRelativePath("?q=1", "/p")).toBeNull();
  });

  it("treats only scheme-less targets as relative", () => {
    for (const href of ["reps.py", "src/app.py", "./notes.md", "..\\x.txt", "#top", "?q=1"]) {
      expect(isRelativeHref(href)).toBe(true);
    }
    for (const href of ["https://a.com", "http://a.com/x", "mailto:a@b.c", "file:///tmp/a", "C:foo"]) {
      expect(isRelativeHref(href)).toBe(false);
    }
  });

  it("renders file, plain and web links per base folder", async () => {
    const text = "[reps](reps.py) [win](..\\x.txt) [top](#top) [q](?q=1) [web](https://a.com) [abs](/tmp/a.py)";
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text, baseDir: "/home/me/proj" })));
      const buttons = [...host.querySelectorAll("button")].map((b) => b.getAttribute("title"));
      expect(buttons).toEqual([
        "/home/me/proj/reps.py",
        "/tmp/a.py",
      ]);
      expect([...host.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["https://a.com"]);
      expect(host.textContent).toContain("win top");

      await act(async () => root.render(createElement(ChatMarkdown, { text, baseDir: null })));
      expect([...host.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["abs"]);
      expect([...host.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["https://a.com"]);
      expect(host.textContent).toContain("reps win top q");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("opens a file:// link with an escaped space instead of the app origin", async () => {
    const file = "C:/Users/you/OneDrive/Documents/Chat Downloads/Project_Draft_v2_EN.docx";
    const text =
      "[Project_Draft_v2_EN.docx](file:///C:/Users/you/OneDrive/Documents/Chat%20Downloads/Project_Draft_v2_EN.docx)";
    const openFile = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, "ogb", { configurable: true, value: { openFile } });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text })));
      expect(host.querySelector("a")).toBeNull();
      const button = host.querySelector("button") as HTMLButtonElement;
      expect(button?.getAttribute("title")).toBe(file);
      await act(async () => button.click());
      expect(openFile).toHaveBeenCalledWith(file, undefined);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      Reflect.deleteProperty(window, "ogb");
    }
  });

  it("opens a markdown link to a backslash Windows path", async () => {
    const file = "C:\\Users\\you\\Desktop\\demo-app\\out\\clip.mp4";
    const openFile = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, "ogb", { configurable: true, value: { openFile } });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text: `[clip.mp4](${file})` })));
      expect(host.querySelector("a")).toBeNull();
      const button = host.querySelector("button") as HTMLButtonElement;
      expect(button?.getAttribute("title")).toBe(file);
      await act(async () => button.click());
      expect(openFile).toHaveBeenCalledWith(file, undefined);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      Reflect.deleteProperty(window, "ogb");
    }
  });

  it("opens an angle-bracketed Windows path with spaces", async () => {
    const file = "C:\\My Drive\\bots\\out\\clip (1).mp4";
    const openFile = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, "ogb", { configurable: true, value: { openFile } });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text: `[clip.mp4](<${file}>)` })));
      expect(host.querySelector("a")).toBeNull();
      const button = host.querySelector("button") as HTMLButtonElement;
      expect(button?.getAttribute("title")).toBe(file);
      await act(async () => button.click());
      expect(openFile).toHaveBeenCalledWith(file, undefined);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      Reflect.deleteProperty(window, "ogb");
    }
  });

  describe("local paths as written", () => {
    const open = async (text: string, streaming = false, baseDir?: string) => {
      const openFile = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(window, "ogb", { configurable: true, value: { openFile } });
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      try {
        await act(async () => root.render(createElement(ChatMarkdown, { text, streaming, baseDir })));
        for (const link of host.querySelectorAll<HTMLButtonElement>("[data-file-link]")) await act(async () => link.click());
        return { opened: openFile.mock.calls.map(([file]) => file), text: host.textContent };
      } finally {
        await act(async () => root.unmount());
        host.remove();
        Reflect.deleteProperty(window, "ogb");
      }
    };

    it("opens and lists whole file names with # or ? in the name or its folder", async () => {
      const bill = "C:\\work\\C#\\Invoice #12.pdf";
      const report = "보고서 최종 #2 (50%).pdf";
      const draft = "/tmp/why?/draft?2.pdf";
      const text = `[bill](<${bill}>) [report](<${report}>) [draft](file://${draft})`;
      expect.soft((await open(text, false, "C:\\work")).opened).toEqual([bill, `C:\\work\\${report}`, draft]);
      expect(localLinks(text)).toEqual([bill, draft]);
    });

    it("opens app.ts for a line or column but prefers a real file named app.ts:12", async () => {
      const dir = botFiles({ "app.ts": "source" });
      const file = join(dir, "app.ts");
      const read = async (href: string) => {
        const text = `[source](<${href}>)`;
        const serve = linkedFetch(dir, text);
        const { opened } = await open(text, false, dir);
        return Promise.all(opened.map(async (path: string) => {
          const res = await serve(linkedFileSrc("t1", path));
          return [res.status, await res.text()];
        }));
      };
      for (const href of ["app.ts:120", "app.ts:120:7", `${file}:120`, `${file}:120:7`]) {
        expect.soft(await read(href), href).toEqual([[200, "source"]]);
      }
      if (process.platform !== "win32") {
        writeFileSync(`${file}:12`, "named");
        expect(await read(`${file}:12`)).toEqual([[200, "named"]]);
      }
    });

    it("opens files without their sections, line fragments or queries and keeps an escaped #", async () => {
      const text = "[guide](/tmp/guide.html#install) [code](/tmp/app.py#L3) [tab](file:///tmp/page.html?tab=2) [bill](/tmp/Invoice%20%2312.pdf)"
        + " [route](/tmp/dist/index.html#/docs/start.md) [fresh](/tmp/style.css?v=1.0.3) [part](/tmp/notes.md#2.1) [zoom](/tmp/plan.pdf#page=3&zoom=1.5)";
      const files = ["/tmp/guide.html", "/tmp/app.py", "/tmp/page.html", "/tmp/Invoice #12.pdf", "/tmp/dist/index.html", "/tmp/style.css", "/tmp/notes.md", "/tmp/plan.pdf"];
      expect((await open(text)).opened).toEqual(files);
      expect(localLinks(text)).toEqual(files);
    });

    it("opens every backslash and punctuation pair with encoded URL delimiters, plain and in angle brackets", async () => {
      const files = [..."._-()[]#~!$&'+,;=@^`{}"].map((mark) => `C:\\Users\\me\\.orbit\\${mark}x\\clip.mp4`).concat("C:\\.hidden\\x.txt");
      const text = files.map((file) => {
        const href = file.replaceAll("#", "%23");
        return `[a](${href}) [b](<${href}>)`;
      }).join("\n\n");
      expect((await open(text)).opened).toEqual(files.flatMap((file) => [file, file]));
    });

    it("keeps the target apart from its title", async () => {
      const file = "C:\\Users\\me\\.orbit\\clip.mp4";
      expect((await open(`[a](${file} "title") [b](<${file}> 'title')`)).opened).toEqual([file, file]);
    });

    it("keeps the target while a reply streams", async () => {
      const file = "C:\\Users\\me\\.orbit\\workspaces\\b\\clip.mp4";
      expect((await open(`Done.\n\n[clip.mp4](${file})`, true)).opened).toEqual([file]);
    });

    it("never rewrites a link in code", async () => {
      const link = "[a](C:\\x\\.y.txt)";
      const shown = await open(`\`${link}\`\n\n\`\`\`\n${link}\n\`\`\``);
      expect(shown.opened).toEqual([]);
      expect(shown.text?.split(link)).toHaveLength(3);
    });

    it("asks the phone route for the path as written", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([0]), { status: 206 })));
      const file = "C:\\Users\\me\\.orbit\\workspaces\\b\\clip.mp4";
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      try {
        await act(async () => root.render(createElement(ChatMarkdown, { text: `[clip.mp4](${file})`, threadId: "t1" })));
        await act(async () => {
          await vi.waitFor(() => {
            expect(host.querySelector("video")).not.toBeNull();
          });
        });
        expect(host.querySelector("video")?.getAttribute("src")).toBe(`/api/threads/t1/linked-file?path=${encodeURIComponent(file)}`);
      } finally {
        await act(async () => root.unmount());
        host.remove();
        vi.unstubAllGlobals();
      }
    });
  });

  it("renders a link whose target is stripped as plain text", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text: "[bad](javascript:alert(1)) [empty]()" })));
      expect(host.querySelector("a")).toBeNull();
      expect(host.querySelector("button")).toBeNull();
      expect(host.textContent).toContain("bad empty");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("says why when the resolved file is missing", async () => {
    const openFile = vi.fn().mockRejectedValue(new Error("That file no longer exists"));
    Object.defineProperty(window, "ogb", { configurable: true, value: { openFile } });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text: "[gone](gone.py)", baseDir: "/p" })));
      await act(async () => (host.querySelector("button") as HTMLButtonElement).click());
      expect(openFile).toHaveBeenCalledWith("/p/gone.py", "/p");
      expect(host.textContent).toContain("That file no longer exists");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      Reflect.deleteProperty(window, "ogb");
    }
  });

  it("tells a phone that files open in the desktop app", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text: "[notes.md](C:/My%20Drive/notes.md)" })));
      await act(async () => host.querySelector("button")!.click());
      expect(host.textContent).toContain("Files open in the desktop app");
      expect(host.textContent).not.toContain("newer version");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  describe("link messages by language", () => {
    type Bridge = { openFile?: ReturnType<typeof vi.fn> };
    const clickLink = async (locale: "en" | "ko", ogb: Bridge | undefined, link: string) => {
      if (ogb) Object.defineProperty(window, "ogb", { configurable: true, value: ogb });
      applyLocale(locale);
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      try {
        await act(async () => root.render(createElement(ChatMarkdown, { text: link })));
        await act(async () => host.querySelector("button")!.click());
        return host.querySelector("button")!.nextElementSibling?.textContent;
      } finally {
        await act(async () => root.unmount());
        host.remove();
        applyLocale("en");
        Reflect.deleteProperty(window, "ogb");
      }
    };
    const rejecting = (message: string) => ({ openFile: vi.fn().mockRejectedValue(new Error(message)) });

    it("shows a rejected folder link in Korean", async () => {
      const shown = await clickLink("ko", rejecting("That folder could not be opened"), "[shots](C:/Users/me/shots)");
      expect(shown).toBe("폴더를 열 수 없어요");
    });

    it("shows a rejected file link in Korean", async () => {
      const shown = await clickLink("ko", rejecting("That file no longer exists"), "[notes.md](C:/My%20Drive/notes.md)");
      expect(shown).toBe("파일이 더 이상 없어요");
    });

    it("tells a Korean phone that files open in the desktop app", async () => {
      const shown = await clickLink("ko", undefined, "[notes.md](C:/My%20Drive/notes.md)");
      expect(shown).toBe("파일은 데스크톱 앱에서 열 수 있습니다");
    });

    it("tells an older Korean desktop app to update", async () => {
      const shown = await clickLink("ko", {}, "[notes.md](C:/My%20Drive/notes.md)");
      expect(shown).toBe("파일을 열려면 데스크톱 앱을 최신 버전으로 업데이트해야 합니다");
    });

    it("keeps the English text in English", async () => {
      const shown = await clickLink("en", rejecting("That folder could not be opened"), "[shots](C:/Users/me/shots)");
      expect(shown).toBe("That folder could not be opened");
    });

    it("shows an unknown message as it came", async () => {
      const shown = await clickLink("ko", rejecting("EPERM: operation not permitted"), "[notes.md](C:/My%20Drive/notes.md)");
      expect(shown).toBe("EPERM: operation not permitted");
    });
  });

  it("asks an older desktop app without file opening to update", async () => {
    Object.defineProperty(window, "ogb", { configurable: true, value: {} });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text: "[notes.md](C:/My%20Drive/notes.md)" })));
      await act(async () => host.querySelector("button")!.click());
      expect(host.textContent).toContain("Opening files needs a newer version of the desktop app");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      Reflect.deleteProperty(window, "ogb");
    }
  });

  describe("file link right-click", () => {
    const rightClick = async (ogb: object | undefined, text: string, baseDir?: string, then?: (host: HTMLElement) => Promise<void>) => {
      if (ogb) Object.defineProperty(window, "ogb", { configurable: true, value: ogb });
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      try {
        await act(async () => root.render(createElement(ChatMarkdown, { text, baseDir })));
        const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 50 });
        await act(async () => void host.querySelector("button")!.dispatchEvent(event));
        const items = [...document.querySelectorAll("[data-file-menu] [role=menuitem]")].map((item) => item.textContent);
        await then?.(host);
        return { prevented: event.defaultPrevented, text: host.textContent, items };
      } finally {
        await act(async () => root.unmount());
        host.remove();
        Reflect.deleteProperty(window, "ogb");
      }
    };
    const item = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("[data-file-menu] [role=menuitem]")].find((each) => each.textContent === name)!;

    it.each(["Save as", "Show in folder"])("%s takes the same file as Open when both names exist on the Mac", async action => {
      const exact = "/Users/me/notes.txt:12";
      const files = new Map([["/Users/me/notes.txt", "other"], [exact, "requested"]]);
      const used: string[] = [];
      const take = async (path: string) => { used.push(files.get(path)!); };
      const localMediaFile = async ({ path }: { path: string }) => files.has(path) ? path : null;
      await rightClick({ platform: "darwin", localMediaFile, openFile: take, showInFolder: take, saveFile: take }, `[notes](${exact})`, undefined, async host => {
        await act(async () => item("Open").click());
        await act(async () => void host.querySelector("button")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
        await act(async () => item(action).click());
        expect(used).toEqual(["requested", "requested"]);
      });
    });

    it("opens the app menu with the native menu's actions and keeps the browser menu away", async () => {
      const fileMenu = vi.fn();
      const openFile = vi.fn().mockResolvedValue(undefined);
      const showInFolder = vi.fn().mockResolvedValue(undefined);
      const saveFile = vi.fn().mockResolvedValue(undefined);
      const localMediaFile = vi.fn().mockResolvedValue("/p/real/clip.mp4");
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
      const result = await rightClick({ fileMenu, openFile, showInFolder, saveFile, localMediaFile }, "[1080p](clip.mp4)", "/p", async () => {
        expect(localMediaFile).toHaveBeenCalledWith({ path: "/p/clip.mp4" });
        await act(async () => item("Show in folder").click());
        expect(showInFolder).toHaveBeenCalledWith("/p/clip.mp4", "/p");
        expect(document.querySelector("[data-file-menu]:not([data-closing])")).toBeNull();
        await act(async () => void document.querySelector<HTMLElement>("[data-file-link]")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
        await act(async () => item("Save as").click());
        expect(saveFile).toHaveBeenCalledWith("/p/real/clip.mp4");
        await act(async () => void document.querySelector<HTMLElement>("[data-file-link]")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 1 })));
        await act(async () => item("Copy path").click());
        expect(writeText).toHaveBeenCalledWith("/p/real/clip.mp4");
        await act(async () => void document.querySelector<HTMLElement>("[data-file-link]")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 2 })));
        await act(async () => item("Open").click());
        expect(openFile).toHaveBeenCalledWith("/p/clip.mp4", "/p");
      });
      vi.unstubAllGlobals();
      expect(result.items).toEqual(["Open", "Show in folder", "Save as", "Copy path"]);
      expect(fileMenu).not.toHaveBeenCalled();
      expect(result.prevented).toBe(true);
    });

    it("offers no Save as and copies the link's own path when it resolves outside the bot's folder", async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
      const result = await rightClick({ openFile: vi.fn(), showInFolder: vi.fn(), saveFile: vi.fn(), localMediaFile: vi.fn().mockResolvedValue("/elsewhere/secret.py") }, "[report](report.py)", "/p", async () => {
        await act(async () => item("Copy path").click());
      });
      vi.unstubAllGlobals();
      expect(result.items).toEqual(["Open", "Show in folder", "Copy path"]);
      expect(writeText).toHaveBeenCalledWith("/p/report.py");
    });

    it("leaves the default menu alone without the bridge", async () => {
      expect((await rightClick(undefined, "[notes](C:/My%20Drive/notes.md)")).prevented).toBe(false);
      const older = await rightClick({ fileMenu: vi.fn() }, "[notes](C:/My%20Drive/notes.md)");
      expect(older.prevented).toBe(false);
    });

    it("offers no Save as for a folder or a missing file, and says why Show in folder failed", async () => {
      const showInFolder = vi.fn().mockRejectedValue(new Error("That file no longer exists"));
      const result = await rightClick({ openFile: vi.fn(), showInFolder, saveFile: vi.fn(), localMediaFile: vi.fn().mockResolvedValue(null) }, "[gone](gone.py)", "/p", async (host) => {
        await act(async () => item("Show in folder").click());
        expect(host.textContent).toContain("That file no longer exists");
      });
      expect(result.prevented).toBe(true);
      expect(result.items).toEqual(["Open", "Show in folder", "Copy path"]);
    });
  });

  it.each([
    ["en", "This file is outside the bot's folder, so it can't open here."],
    ["ko", "이 파일은 봇 폴더 밖에 있어서 여기서는 열 수 없어요."],
  ] as const)("explains an outside-folder refusal in %s without a desktop bridge", async (locale, message) => {
    applyLocale(locale);
    const fetchFile = vi.fn(async () => new Response(JSON.stringify({ error: "not found", reason: "outside" }), { status: 404 }));
    vi.stubGlobal("fetch", fetchFile);
    const host = document.createElement("div");
    const root = createRoot(host);
    const file = "C:\\Users\\alice\\Desktop\\donecheck-demo.mp4";
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text: `[donecheck-demo.mp4](<${file}>)`, threadId: "t1" })));
      expect(host.textContent).toContain(message);
      expect(host.textContent).toContain("donecheck-demo.mp4");
      const refusal = host.querySelector('[data-file-unavailable="outside"]')!;
      expect(refusal.firstElementChild?.textContent).toBe("donecheck-demo.mp4");
      expect(refusal.lastElementChild?.textContent).toBe(message);
      expect(host.querySelector("button, a, video")).toBeNull();
      expect(fetchFile).toHaveBeenCalledTimes(1);
      expect(fetchFile).toHaveBeenCalledWith(`/api/threads/t1/linked-file?path=${encodeURIComponent(file)}`, { headers: { Range: "bytes=0-0" } });
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
      applyLocale("en");
    }
  });

  it("waits to play a video and shows a pdf in the pane", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([0]), { status: 206 })));
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const text = "[clip.mp4](C:/clips/clip.mp4)\n\n[notes.pdf](C:/clips/notes.pdf)";
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text, threadId: "t1" })));
      await act(async () => {
        await vi.waitFor(() => {
          expect(host.querySelector("video")).not.toBeNull();
        });
      });
      const video = host.querySelector("video")!;
      expect(video.hasAttribute("autoplay")).toBe(false);
      expect(video.muted).toBe(false);
      expect(video.getAttribute("preload")).toBe("metadata");
      const pdf = host.querySelector<HTMLButtonElement>("[data-show-card]")!;
      expect(pdf.textContent).toContain("notes.pdf");
      await act(async () => pdf.click());
      expect(pdf.hasAttribute("data-showing")).toBe(true);
      expect(host.querySelector("iframe")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("hands focus back to a scrubbed video so Space plays and pauses it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([0]), { status: 206 })));
    const host = document.createElement("div");
    const composer = document.createElement("textarea");
    document.body.append(host, composer);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text: "[clip.mp4](C:/clips/clip.mp4)", threadId: "t1" })));
      await act(async () => {
        await vi.waitFor(() => {
          expect(host.querySelector("video")).not.toBeNull();
        });
      });
      const video = host.querySelector("video")!;
      const blurred = vi.fn();
      video.addEventListener("blur", blurred);
      video.setAttribute("tabindex", "0");
      video.focus();
      await act(async () => { video.dispatchEvent(new Event("seeked")); });
      expect(blurred).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(video);
      composer.focus();
      blurred.mockClear();
      await act(async () => { video.dispatchEvent(new Event("seeked")); });
      expect(blurred).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(composer);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      composer.remove();
      vi.unstubAllGlobals();
    }
  });

  describe("phone video full screen", () => {
    let host: HTMLDivElement;
    let root: Root;
    let shown: Element | null;
    let layers: WindowEventMap["orbit:back-layer"][];
    const record = (event: WindowEventMap["orbit:back-layer"]) => layers.push(event);
    const setFullscreen = (element: Element | null) => {
      shown = element;
      document.dispatchEvent(new Event("fullscreenchange"));
    };

    async function mount(touch = true, supported = true) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([0]), { status: 206 })));
      vi.stubGlobal("matchMedia", (query: string) => ({ matches: touch && query === "(pointer: coarse)", addEventListener() {}, removeEventListener() {} }));
      Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: supported });
      Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => shown });
      Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
        configurable: true,
        value: supported ? vi.fn(async function (this: Element) { setFullscreen(this); }) : undefined,
      });
      document.exitFullscreen = vi.fn(async () => setFullscreen(null));
      await act(async () => root.render(createElement(ChatMarkdown, { text: "[clip.mp4](C:/clips/clip.mp4)", threadId: "t1" })));
      await act(async () => {
        await vi.waitFor(() => {
          expect(host.querySelector("video")).not.toBeNull();
        });
      });
    }
    const button = () => host.querySelector<HTMLButtonElement>("[data-phone-video-fullscreen]");

    beforeEach(() => {
      shown = null;
      layers = [];
      window.addEventListener("orbit:back-layer", record);
      host = document.body.appendChild(document.createElement("div"));
      root = createRoot(host);
    });

    afterEach(async () => {
      await act(async () => root.unmount());
      host.remove();
      window.removeEventListener("orbit:back-layer", record);
      Reflect.deleteProperty(document, "fullscreenEnabled");
      Reflect.deleteProperty(document, "fullscreenElement");
      Reflect.deleteProperty(HTMLElement.prototype, "requestFullscreen");
      Reflect.deleteProperty(document, "exitFullscreen");
      vi.unstubAllGlobals();
      applyLocale("en");
    });

    it("puts the wrapper holding the same video into full screen and turns the browser button off", async () => {
      await mount();
      const video = host.querySelector("video")!;
      const play = vi.spyOn(video, "play");
      const pause = vi.spyOn(video, "pause");
      expect(video.getAttribute("controlslist")).toBe("nofullscreen");
      expect(video.className).toContain("[&::-webkit-media-controls-fullscreen-button]:hidden");
      await act(async () => button()!.click());
      expect(shown).toBe(video.parentElement);
      expect(shown).not.toBe(video);
      expect(host.querySelector("video")).toBe(video);
      expect(button()!.getAttribute("aria-label")).toBe("Exit full screen");
      expect(play).not.toHaveBeenCalled();
      expect(pause).not.toHaveBeenCalled();
      expect(video.className).toContain("object-contain");
      expect(video.className).toContain("[&::-webkit-media-controls-fullscreen-button]:hidden");
    });

    it("exits with the same button and keeps the video element", async () => {
      await mount();
      const video = host.querySelector("video")!;
      await act(async () => button()!.click());
      await act(async () => button()!.click());
      expect(document.exitFullscreen).toHaveBeenCalledTimes(1);
      expect(shown).toBeNull();
      expect(host.querySelector("video")).toBe(video);
      expect(button()!.getAttribute("aria-label")).toBe("Full screen");
    });

    it("focuses the video on entry so the browser shows its controls", async () => {
      await mount();
      const video = host.querySelector("video")!;
      video.setAttribute("tabindex", "0");
      expect(document.activeElement).not.toBe(video);
      await act(async () => button()!.click());
      expect(document.activeElement).toBe(video);
    });

    it("lets phone Back leave full screen first", async () => {
      await mount();
      expect(layers).toHaveLength(0);
      await act(async () => button()!.click());
      const layer = layers.at(-1)!;
      expect(layer.detail.close).toBeTypeOf("function");
      await act(async () => layer.detail.close!());
      expect(shown).toBeNull();
      expect(layers.at(-1)!.detail.close).toBeUndefined();
    });

    it("drops the Back layer when the browser leaves full screen itself", async () => {
      await mount();
      await act(async () => button()!.click());
      await act(async () => setFullscreen(null));
      expect(layers.at(-1)!.detail.close).toBeUndefined();
      expect(button()!.getAttribute("aria-label")).toBe("Full screen");
    });

    it("ignores another element's full screen", async () => {
      await mount();
      await act(async () => setFullscreen(document.body));
      expect(button()!.getAttribute("aria-label")).toBe("Full screen");
      expect(layers).toHaveLength(0);
    });

    it("names the button in Korean with a real icon", async () => {
      applyLocale("ko");
      await mount();
      expect(button()!.getAttribute("aria-label")).toBe("전체 화면");
      expect(button()!.title).toBe("전체 화면");
      expect(button()!.querySelector("svg")).not.toBeNull();
      expect(button()!.textContent).toBe("");
      await act(async () => button()!.click());
      expect(button()!.getAttribute("aria-label")).toBe("전체 화면 종료");
    });

    it("hands Space back to a desktop video after the browser's full screen button", async () => {
      await mount(false);
      const video = host.querySelector("video")!;
      const blurred = vi.fn();
      video.addEventListener("blur", blurred);
      video.setAttribute("tabindex", "0");
      video.focus();
      await act(async () => setFullscreen(video));
      await act(async () => setFullscreen(null));
      expect(blurred).toHaveBeenCalledTimes(2);
      expect(document.activeElement).toBe(video);
    });

    it("sizes the touch target and keeps it off the seek bar", async () => {
      await mount();
      const classes = button()!.className;
      expect(classes).toContain("h-11");
      expect(classes).toContain("w-11");
      expect(classes).toContain("bottom-14");
    });

    it.each([
      ["a mouse pointer", true, false],
      ["no element full screen", false, true],
    ] as const)("renders the plain video with %s", async (_, supported, touch) => {
      await mount(touch, supported);
      expect(button()).toBeNull();
      const video = host.querySelector("video")!;
      expect(video.hasAttribute("controlslist")).toBe(false);
      expect(video.className).not.toContain("[&::-webkit-media-controls-fullscreen-button]:hidden");
      expect(video.parentElement!.tagName).not.toBe("SPAN");
    });
  });

  describe("show cards", () => {
    const text = ["signups.png", "launch-deck.pdf", "sync-flow.html", "notes.md", "report.docx"].map((name) => `[${name}](C:\\w\\${name})`).join("\n\n");
    let host: HTMLElement;
    let root: Root;
    const cards = () => [...host.querySelectorAll<HTMLButtonElement>("[data-show-card]")];
    beforeEach(async () => {
      Object.defineProperty(window, "ogb", { configurable: true, value: { openFile: vi.fn() } });
      vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([0]), { status: 206 })));
      host = document.createElement("div");
      document.body.append(host);
      root = createRoot(host);
      await act(async () => root.render(createElement(ChatMarkdown, { text, threadId: "t1" })));
    });
    afterEach(async () => {
      await act(async () => root.unmount());
      host.remove();
      Reflect.deleteProperty(window, "ogb");
      vi.unstubAllGlobals();
      applyLocale("en");
    });

    it("turns image, PDF, web page and document links into cards, the showable ones with the panel icon", () => {
      expect(cards().map((card) => card.textContent)).toEqual(["signups.pngImage", "launch-deck.pdfPDF", "sync-flow.htmlWeb page", "report.docxDOCX"]);
      expect(cards().map((card) => Boolean(card.querySelector("[data-show-icon]")))).toEqual([true, true, true, false]);
      expect(host.querySelector("[data-file-link]")?.textContent).toBe("notes.md");
    });

    it("opens a document card in its default app", async () => {
      await act(async () => cards()[3]!.click());
      expect(window.ogb!.openFile).toHaveBeenCalledWith("C:\\w\\report.docx", undefined);
      expect(cards()[3]!.hasAttribute("data-showing")).toBe(false);
    });

    it("drops the parentheses a bot wraps around a card", async () => {
      const wrapped = "- **PDF:**\n  `C:\\w\\a.pdf`\n  ([a.pdf](<C:\\w\\a.pdf>))\n- see (the [notes](C:\\w\\notes.md))";
      await act(async () => root.render(createElement(ChatMarkdown, { key: "wrapped", text: wrapped, threadId: "t1" })));
      const item = host.querySelector("li")!;
      expect(item.querySelector("[data-show-card]")).not.toBeNull();
      expect(item.textContent).not.toMatch(/[()]/);
      expect(host.querySelectorAll("li")[1]!.textContent).toBe("see (the notes)");
    });

    it("lights the showing card and a tap shows it again after a close", async () => {
      await act(async () => showItem({ threadId: "t1", path: "C:\\w\\sync-flow.html", kind: "page" }));
      expect(cards().map((card) => card.hasAttribute("data-showing"))).toEqual([false, false, true, false]);
      await act(async () => closeShow());
      expect(cards().some((card) => card.hasAttribute("data-showing"))).toBe(false);
      await act(async () => cards()[2]!.click());
      expect(cards()[2]!.hasAttribute("data-showing")).toBe(true);
      expect(cards()[2]!.getAttribute("aria-pressed")).toBe("true");
    });

    it("opens an angle-bracketed page path with spaces as a web page tab", async () => {
      const file = "C:\\My Files\\week plan.html";
      await act(async () => root.render(createElement(ChatMarkdown, { key: "spaced", text: `[week plan.html](<${file}>)`, threadId: "t1" })));
      expect(cards().map((card) => card.textContent)).toEqual(["week plan.htmlWeb page"]);
      await act(async () => cards()[0]!.click());
      expect(lastShown("t1")).toMatchObject({ path: file, kind: "page" });
    });

    it("names the kinds in Korean", async () => {
      applyLocale("ko");
      await act(async () => root.render(createElement(ChatMarkdown, { key: "ko", text, threadId: "t1" })));
      expect(cards().map((card) => card.textContent)).toEqual(["signups.png이미지", "launch-deck.pdfPDF", "sync-flow.html웹 페이지", "report.docxDOCX"]);
    });
  });

  describe("files named in a sentence", () => {
    const sentences = "Updated [test.txt](C:\\w\\test.txt) to say test4.\n\nGenerated a dog image: [the dog](C:\\w\\dog.png).\n\nSaved to [dog.png](C:\\w\\dog.png).";
    const read = ["Updated test.txt to say test4.", "Generated a dog image: the dog.", "Saved to dog.png."];
    let host: HTMLElement;
    let root: Root;
    const links = () => [...host.querySelectorAll<HTMLButtonElement>("[data-file-link]")];
    const cards = () => [...host.querySelectorAll<HTMLButtonElement>("[data-show-card]")];
    const lines = () => [...host.querySelectorAll("p")].map((line) => line.textContent);
    const mount = (text: string, pictured = false) => act(async () => root.render(createElement(ChatMarkdown, { text, threadId: "t1", pictured })));
    const desktop = () => Object.defineProperty(window, "ogb", { configurable: true, value: { openFile: vi.fn() } });
    const phoneFiles = () => act(async () => {
      await vi.waitFor(() => expect(host.querySelector("[data-show-card], [data-phone-media], [data-file-link]")).not.toBeNull());
    });
    beforeEach(() => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([0]), { status: 206 })));
      host = document.createElement("div");
      document.body.append(host);
      root = createRoot(host);
    });
    afterEach(async () => {
      await act(async () => root.unmount());
      host.remove();
      Reflect.deleteProperty(window, "ogb");
      vi.unstubAllGlobals();
    });

    it.each([["lake.png", "img"], ["lake.mp3", "audio"], ["lake.mp4", "video"]])("offers a copy when %s cannot play or display", async (name, tag) => {
      const path = `C:\\w\\${name}`;
      await mount(`${tag === "img" ? "!" : ""}[Lake](<${path}>)`);
      await vi.waitFor(() => expect(host.querySelector(tag)).not.toBeNull());
      await act(async () => host.querySelector(tag)!.dispatchEvent(new Event("error")));
      expect(host.textContent).toContain(name);
      expect(host.textContent).toContain("Could not show this file");
      const saved: Array<string | null> = [];
      const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { saved.push(this.getAttribute("href")); });
      try {
        await act(async () => host.querySelector("button")!.click());
        expect(saved).toEqual([linkedFileSrc("t1", path)]);
      } finally {
        click.mockRestore();
      }
    });

    it("draws a file named in a sentence as the plain file link, with no box, icon or thumbnail", async () => {
      desktop();
      await mount(`${sentences}\n\nNotes: [notes.md](C:\\w\\notes.md)`);
      expect(lines()).toEqual([...read, "Notes: notes.md"]);
      expect(links().map((link) => link.textContent)).toEqual(["test.txt", "the dog", "dog.png", "notes.md"]);
      expect(new Set(links().map((link) => link.className)).size).toBe(1);
      expect(links()[0]!.className).toContain("underline");
      expect(cards()).toHaveLength(0);
      expect(host.querySelector("p img, p svg")).toBeNull();
    });

    it("keeps the card for a file on its own line", async () => {
      desktop();
      await mount("Here it is:\n[dog.png](C:\\w\\dog.png)\n\n- [a.pdf](C:\\w\\a.pdf)\n- Report: [d.pdf](C:\\w\\d.pdf)\n\n**[b.pdf](C:\\w\\b.pdf)**");
      expect(cards().map((card) => card.textContent)).toEqual(["dog.pngImage", "a.pdfPDF", "b.pdfPDF"]);
      expect(links().map((link) => link.textContent)).toEqual(["d.pdf"]);
    });

    it("opens a sentence link's file in the pane, a text file too", async () => {
      desktop();
      await mount(sentences);
      await act(async () => links()[0]!.click());
      expect(lastShown("t1")).toEqual({ threadId: "t1", path: "C:\\w\\test.txt", kind: "text" });
      await act(async () => links()[1]!.click());
      expect(lastShown("t1")).toEqual({ threadId: "t1", path: "C:\\w\\dog.png", kind: "image" });
      expect(window.ogb!.openFile).not.toHaveBeenCalled();
    });

    it("opens a sentence link the pane can't show in its default app, and keeps the file menu", async () => {
      desktop();
      await mount("Wrote [the report](C:\\w\\report.docx) for you.");
      await act(async () => links()[0]!.click());
      expect(window.ogb!.openFile).toHaveBeenCalledWith("C:\\w\\report.docx", undefined);
      await act(async () => void links()[0]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
      expect(document.querySelector("[data-file-menu]")).not.toBeNull();
    });

    it("saves the posted picture from the inline link's menu", async () => {
      const path = "C:/work/result.png";
      const src = "/api/attachments/posted-result.png";
      const saveFile = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(window, "ogb", { configurable: true, value: {
        openFile: vi.fn(), saveFile, localMediaFile: vi.fn().mockResolvedValue(path),
      } });
      const saved: (string | null)[][] = [];
      const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
        saved.push([this.getAttribute("href"), this.getAttribute("download")]);
      });
      try {
        await act(async () => root.render(createElement(ChatMarkdown, {
          text: `See [result](${path}) here.`, threadId: "t1", savedPictures: { [path]: "posted-result.png" },
        })));
        await act(async () => void links()[0]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
        const save = [...document.querySelectorAll<HTMLButtonElement>("[data-file-menu] [role=menuitem]")].find((item) => item.textContent === "Save as")!;
        await act(async () => save.click());
        expect(saved).toEqual([[src, "result.png"]]);
        expect(saveFile).not.toHaveBeenCalled();
      } finally {
        download.mockRestore();
      }
    });

    it("draws no second picture for a file the reply already showed", async () => {
      desktop();
      await mount("Generated a dog image: [dog.png](C:\\w\\dog.png).\n\n[dog.png](C:\\w\\dog.png)", true);
      expect(links().map((link) => link.textContent)).toEqual(["dog.png"]);
      expect(cards().map((card) => card.textContent)).toEqual(["dog.pngImage"]);
      expect(host.querySelector("img")).toBeNull();
      await act(async () => cards()[0]!.click());
      expect(cards()[0]!.hasAttribute("data-showing")).toBe(true);
    });

    it("draws the same plain link on a phone, and a tap shows the file in the pane", async () => {
      await mount(sentences);
      await phoneFiles();
      expect(lines()).toEqual(read);
      expect(links().map((link) => link.textContent)).toEqual(["test.txt", "the dog", "dog.png"]);
      expect(links()[0]!.className).toContain("underline");
      expect(cards()).toHaveLength(0);
      expect(host.querySelector("p img, p svg, [data-phone-media]")).toBeNull();
      await act(async () => links()[0]!.click());
      expect(lastShown("t1")).toEqual({ threadId: "t1", path: "C:\\w\\test.txt", kind: "text" });
      await act(async () => links()[1]!.click());
      expect(lastShown("t1")).toEqual({ threadId: "t1", path: "C:\\w\\dog.png", kind: "image" });
    });

    it("saves a sentence link the pane can't show on a phone", async () => {
      const saved: [string | null, string | null][] = [];
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { saved.push([this.getAttribute("href"), this.getAttribute("download")]); });
      await mount("Wrote [the report](C:\\w\\report.docx) for you.");
      await phoneFiles();
      await act(async () => links()[0]!.click());
      expect(saved).toEqual([["/api/threads/t1/linked-file?path=C%3A%5Cw%5Creport.docx", "report.docx"]]);
      vi.restoreAllMocks();
    });

    describe("the picture a sentence links to", () => {
      const src = (name: string) => `/api/threads/t1/linked-file?path=${encodeURIComponent(`C:\\w\\${name}`)}`;
      const pictures = () => [...host.querySelectorAll<HTMLImageElement>("[data-linked-picture] img")];

      it("draws once under the text and keeps the links", async () => {
        desktop();
        await mount(sentences);
        expect(pictures().map((picture) => picture.getAttribute("src"))).toEqual([src("dog.png")]);
        expect(host.querySelector(".chat-md")!.lastElementChild!.hasAttribute("data-linked-picture")).toBe(true);
        expect(lines()).toEqual(read);
        expect(links().map((link) => link.textContent)).toEqual(["test.txt", "the dog", "dog.png"]);
        expect(host.querySelector("[data-linked-picture]")!.textContent).toBe("");
      });

      it("marks the picture with the card's pane icon, and a click on it opens the viewer", async () => {
        desktop();
        await act(async () => closeShow());
        await mount("Saved to [plot.png](C:\\w\\plot.png).");
        const icons = [...host.querySelectorAll<SVGElement>("[data-linked-picture] button svg")];
        expect(icons.map((icon) => icon.hasAttribute("data-show-icon"))).toEqual([true]);
        expect(icons[0]!.parentElement!.className).toContain("rounded-full bg-black/55 text-white");
        expect(host.querySelectorAll("[data-linked-picture] button")).toHaveLength(1);
        await act(async () => void icons[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
        expect(document.querySelector("[data-media-viewer] img")?.getAttribute("src")).toBe(src("plot.png"));
        expect(lastShown("t1")?.path).not.toBe("C:\\w\\plot.png");
      });

      it("opens the file card's menu on a right-click, on the link and on the picture", async () => {
        desktop();
        const menu = async (target: Element) => {
          const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 50 });
          await act(async () => void target.dispatchEvent(event));
          const open = [...document.querySelectorAll("[data-file-menu]:not([data-closing])")];
          return { prevented: event.defaultPrevented, menus: open.length, name: open[0]?.getAttribute("aria-label"), items: [...(open[0]?.querySelectorAll("[role=menuitem]") ?? [])].map((item) => item.textContent) };
        };
        await mount("[chart.png](C:\\w\\chart.png)");
        const card = await menu(cards()[0]!);
        expect(card).toMatchObject({ prevented: true, menus: 1, name: "chart.png" });
        expect(card.items.length).toBeGreaterThan(0);
        await act(async () => root.render(createElement(ChatMarkdown, { text: "", threadId: "t1" })));
        await mount("Saved to [chart.png](C:\\w\\chart.png).");
        expect(await menu(pictures()[0]!)).toEqual(card);
        await act(async () => root.render(createElement(ChatMarkdown, { text: "", threadId: "t1" })));
        await mount("Saved to [chart.png](C:\\w\\chart.png).");
        expect(await menu(links()[0]!)).toEqual(card);
      });

      it("leaves a long-press on a phone's picture alone, like the card", async () => {
        await mount(sentences);
        await phoneFiles();
        const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
        await act(async () => void pictures()[0]!.dispatchEvent(event));
        expect(event.defaultPrevented).toBe(false);
        expect(document.querySelector("[data-file-menu]:not([data-closing])")).toBeNull();
        expect(host.querySelectorAll("[data-linked-picture] [data-show-icon]")).toHaveLength(1);
      });

      it("draws different pictures in link order", async () => {
        desktop();
        await mount("Made [b.png](C:\\w\\b.png) and [a.png](C:\\w\\a.png), then [b.png](C:\\w\\b.png) again.");
        expect(pictures().map((picture) => picture.getAttribute("src"))).toEqual([src("b.png"), src("a.png")]);
      });

      it("opens the picture in the viewer on a click, and opens nothing before it", async () => {
        desktop();
        await act(async () => closeShow());
        await mount("Saved to [chart.png](C:\\w\\chart.png).");
        expect(lastShown("t1")?.path).not.toBe("C:\\w\\chart.png");
        expect(document.querySelector("[data-media-viewer]")).toBeNull();
        await act(async () => pictures()[0]!.click());
        expect(document.querySelector("[data-media-viewer] img")?.getAttribute("src")).toBe(src("chart.png"));
        expect(lastShown("t1")?.path).not.toBe("C:\\w\\chart.png");
        expect(window.ogb!.openFile).not.toHaveBeenCalled();
      });

      it("draws no picture the bot already showed", async () => {
        desktop();
        await mount(sentences, true);
        expect(pictures()).toHaveLength(0);
        expect(links()).toHaveLength(3);
      });

      it("draws no picture for other files, or for a file on its own line", async () => {
        desktop();
        await mount("Updated [test.txt](C:\\w\\test.txt) and [d.pdf](C:\\w\\d.pdf), see [clip.mp4](C:\\w\\clip.mp4).\n\n[dog.png](C:\\w\\dog.png)");
        expect(pictures()).toHaveLength(0);
        expect(cards().map((card) => card.textContent)).toEqual(["dog.pngImage"]);
      });

      it("draws nothing for a picture that can't load, and keeps its link", async () => {
        desktop();
        await mount("Saved to [chart.png](C:\\w\\chart.png).");
        await act(async () => void pictures()[0]!.dispatchEvent(new Event("error")));
        expect(host.querySelector("[data-linked-picture]")).toBeNull();
        expect(host.querySelector("img")).toBeNull();
        expect(links().map((link) => link.textContent)).toEqual(["chart.png"]);
      });

      it("waits for the reply to settle", async () => {
        desktop();
        await act(async () => root.render(createElement(ChatMarkdown, { text: "Saved to [chart.png](C:\\w\\chart.png).", threadId: "t1", streaming: true })));
        expect(pictures()).toHaveLength(0);
      });

      it("draws the same picture on a phone, and a tap shows it in the pane", async () => {
        await mount(sentences);
        await phoneFiles();
        expect(pictures().map((picture) => picture.getAttribute("src"))).toEqual([src("dog.png")]);
        expect(links().map((link) => link.textContent)).toEqual(["test.txt", "the dog", "dog.png"]);
        await act(async () => pictures()[0]!.click());
        expect(lastShown("t1")).toEqual({ threadId: "t1", path: "C:\\w\\dog.png", kind: "image" });
      });
    });

    it("draws no second picture on a phone either", async () => {
      await mount("[dog.png](C:\\w\\dog.png)", true);
      await phoneFiles();
      expect(cards().map((card) => card.textContent)).toEqual(["dog.pngImage"]);
      expect(host.querySelector("img")).toBeNull();
    });
  });

  it.each(["zip", "docx"])("saves a linked %s card from an authenticated browser without the desktop bridge", async (ext) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status: 206 })));
    const saved: [string | null, string | null][] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { saved.push([this.getAttribute("href"), this.getAttribute("download")]); });
    const host = document.createElement("div");
    const root = createRoot(host);
    const file = `C:/Users/alice/Desktop/file.${ext}`;
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text: `([file](${file}))`, threadId: "t1" })));
      const card = host.querySelector<HTMLButtonElement>("[data-show-card]")!;
      expect(card.textContent).toBe(`file.${ext}${ext.toUpperCase()}`);
      expect(host.textContent).not.toMatch(/[()]/);
      await act(async () => card.click());
      expect(saved).toEqual([[`/api/threads/t1/linked-file?path=${encodeURIComponent(file)}`, `file.${ext}`]]);
    } finally {
      await act(async () => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("shows a linked txt card in the pane from a browser without the desktop bridge", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status: 206 })));
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const host = document.createElement("div");
    const root = createRoot(host);
    const file = "C:/Users/alice/Desktop/file.txt";
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text: `([file](${file}))`, threadId: "t1" })));
      const card = host.querySelector<HTMLButtonElement>("[data-show-card]")!;
      expect(card.textContent).toBe("file.txtTXT");
      expect(card.querySelector("[data-show-icon]")).not.toBeNull();
      await act(async () => card.click());
      expect(lastShown("t1")).toEqual({ threadId: "t1", path: file, kind: "text" });
      expect(download).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("shows a linked md as text from an authenticated browser without the desktop bridge", async () => {
    const ext = "md";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status: 206 })));
    const host = document.createElement("div");
    const root = createRoot(host);
    const file = `C:/clips/file.${ext}`;
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text: `[file](${file})`, threadId: "t1" })));
      await act(async () => host.querySelector<HTMLButtonElement>("[data-file-link]")!.click());
      expect(lastShown("t1")).toEqual({ threadId: "t1", path: file, kind: "text" });
      expect(host.querySelector("a[download]")).toBeNull();
      expect(host.textContent).not.toContain("Files open in the desktop app");
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("opens a remote image in the existing viewer and shows a desktop image link in the pane", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status: 206 })));
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const text = "[picture](C:/clips/picture.png)";
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text, threadId: "t1" })));
      expect(host.querySelector('[data-phone-media="image"]')).not.toBeNull();
      await act(async () => host.querySelector("button")!.click());
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      const openFile = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(window, "ogb", { configurable: true, value: { openFile } });
      await act(async () => root.render(createElement(ChatMarkdown, { key: "local", text, threadId: "t1" })));
      await act(async () => host.querySelector<HTMLButtonElement>("[data-show-card]")!.click());
      expect(host.querySelector("[data-show-card]")!.hasAttribute("data-showing")).toBe(true);
      expect(openFile).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      Reflect.deleteProperty(window, "ogb");
      vi.unstubAllGlobals();
    }
  });

  it.each([["unlisted-folder", 404], ["empty.py", 416]] as const)("opens %s by the one rule", async (name, status) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status, headers: { "content-range": "bytes */0" } })));
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, { text: `[file](C:/clips/${name})`, threadId: "t1" })));
      await act(async () => host.querySelector("button")!.click());
      if (status === 404) expect(host.textContent).toContain("That folder could not be opened");
      else expect(lastShown("t1")).toEqual({ threadId: "t1", path: `C:/clips/${name}`, kind: "text" });
      expect(host.textContent).not.toContain("Files open in the desktop app");
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  describe("a folder link", () => {
    const folder = "C:/Users/홍길동/Desktop/showcase-1111";
    const files = [
      { name: "2026-11-11 쇼케이스 최종 발표 자료 (수정본).html", path: `${folder}/2026-11-11 쇼케이스 최종 발표 자료 (수정본).html`, size: 48_213, modified: 3 },
      { name: "hero-shot.png", path: `${folder}/hero-shot.png`, size: 1_532_001, modified: 2 },
      { name: "notes.txt", path: `${folder}/notes.txt`, size: 812, modified: 1 },
    ];
    const mount = async (link = folder, status = 200, threadId = "t1") => {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).includes("/linked-folder?")
        ? new Response(JSON.stringify(status === 200 ? { files, more: 0 } : { error: "not found" }), { status, headers: { "content-type": "application/json" } })
        : new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      await act(async () => root.render(createElement(ChatMarkdown, { text: `[showcase-1111](${link})`, threadId })));
      await act(async () => host.querySelector("button")!.click());
      return { host, root };
    };
    afterEach(() => {
      act(() => closeShow());
      document.body.replaceChildren();
      Reflect.deleteProperty(window, "ogb");
      vi.unstubAllGlobals();
    });

    it("a remote folder link opens in the side pane, not a popup", async () => {
      const { root } = await mount();
      try {
        expect(fetch).toHaveBeenCalledWith(`/api/threads/t1/linked-folder?path=${encodeURIComponent(folder)}`);
        expect(lastShown("t1")).toEqual({ threadId: "t1", path: folder, kind: "folder" });
        expect(document.querySelector('[role="dialog"]')).toBeNull();
      } finally {
        await act(async () => root.unmount());
      }
    });

    const list = () => Response.json({ files, more: 0 });
    const refused = () => Response.json({ error: "not found" }, { status: 404 });
    const silent = () => Response.json({ error: "not found", deviceId: "home-pc", silent: true }, { status: 404 });
    /** The chat's links as a phone draws them, or the desktop with `ogb`. `answer` is what is said to each question for a list, `went` every address a tab opened at. */
    const links = async (text: string, threadId: string, answer: (path: string) => Response | Promise<Response>, { ogb = false, writer = "home-pc", line = {}, offline = false, blocked = false }: { ogb?: boolean; writer?: string; line?: Record<string, string>; offline?: boolean; blocked?: boolean } = {}) => {
      if (ogb) Object.defineProperty(window, "ogb", { configurable: true, value: { openFile: vi.fn().mockRejectedValue(new Error("That file no longer exists")) } });
      const asked: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "https://wink.test");
        if (url.pathname === "/api/devices") return Response.json({ devices: [{ deviceId: "home-pc", name: "Home", host: "home.example", offline }] });
        if (!url.pathname.endsWith("/linked-folder")) return Response.json({ error: "not found", deviceId: writer || undefined, row: line[url.searchParams.get("row") ?? ""] }, { status: 404 });
        asked.push(url.search);
        return answer(url.searchParams.get("path")!);
      }));
      const went: string[] = [];
      const opened = vi.spyOn(window, "open").mockImplementation((url) => {
        if (blocked) return null;
        went.push(String(url));
        return window;
      });
      const page = document.body.appendChild(document.createElement("div"));
      page.addEventListener("click", (event) => {
        const link = event.target instanceof Element && event.target.closest("a");
        if (link && !event.defaultPrevented) went.push(link.href);
        event.preventDefault();
      });
      const root = createRoot(page.appendChild(document.createElement("div")));
      onTestFinished(() => { act(() => root.unmount()); opened.mockRestore(); });
      const draw = (row?: string) => act(async () => root.render(createElement(ChatMarkdown, { text, threadId, row })));
      await draw();
      return { asked, went, draw, tap: (at = 0) => act(async () => page.querySelectorAll<HTMLElement>("a, button")[at]!.click()) };
    };

    it("opens a phone folder on the PC that wrote the link", async () => {
      const chat = await links(`[Garden](${folder})`, "t-phone", list);
      await chat.tap();
      expect(lastShown("t-phone")).toMatchObject({ threadId: "t-phone", path: folder, kind: "folder" });
      expect(chat.went).toEqual([]);
    });

    it.each([["lets a late tab open", false], ["blocks a late tab", true]])("opens a file without an extension at its PC's own address where the browser %s, and still asks again", async (_how, blocked) => {
      const chat = await links(`[Garden](${folder})`, "t-there", refused, { blocked });
      const address = `https://home.example/api/threads/t-there/linked-file?path=${encodeURIComponent(folder)}`;
      await chat.tap();
      expect(chat.went).toEqual(blocked ? [] : [address]);
      await chat.tap();
      expect(chat.went).toEqual(blocked ? [address] : [address, address]);
      await chat.tap();
      expect(chat.asked).toHaveLength(blocked ? 2 : 3);
      expect(lastShown("t-there")).toBeUndefined();
    });

    it.each([["gives no answer on an iPhone", { blocked: true }, silent], ["gives no answer", {}, silent], ["is off in the device list", { offline: true }, refused]])("asks a PC that %s again at the next tap", async (_how, how, asleep) => {
      let answer = asleep;
      const chat = await links(`[Garden](${folder})`, "t-asleep", () => answer(), how);
      await chat.tap();
      expect(chat.asked).toHaveLength(1);
      expect(paneTabs("t-asleep")).toEqual([]);
      answer = list;
      await chat.tap();
      expect(paneTabs("t-asleep")).toMatchObject([{ path: folder }]);
      act(() => closeAllTabs("t-asleep"));
    });

    it.each([["a phone", {}], ["a phone's own PC", { writer: "" }], ["the desktop", { ogb: true }]])("shows the folder tapped last on %s, whichever list comes back first", async (_where, how) => {
      const [one, two] = ["C:/a/one", "C:/a/two"];
      const answers = new Map<string, (res: Response) => void>();
      const chat = await links(`[One](${one}) [Two](${two})`, "t-late", (path) => new Promise((resolve) => answers.set(path, resolve)), how);
      const answer = (path: string, res = list()) => act(async () => answers.get(path)!(res));
      await chat.tap(0);
      await chat.tap(1);
      await answer(two);
      await answer(one);
      expect(paneTabs("t-late")).toMatchObject([{ path: two }]);
      await chat.tap(0);
      await chat.tap(1);
      await chat.tap(0);
      await answer(two);
      await answer(one);
      expect(paneTabs("t-late")).toMatchObject([{ path: two }, { path: one }]);
      expect(lastShown("t-late")?.path).toBe(one);
      await chat.tap(0);
      await chat.tap(1);
      await answer(one, refused());
      expect(chat.went).toEqual([]);
      act(() => closeAllTabs("t-late"));
    });

    it.each([
      ["opened another tab", () => showMedia("t-gone")],
      ["left the chat", () => closeShow()],
      ["laid the chat list over the chat", () => setFront(["pine", "drawer"])],
    ])("opens no list once the person %s", async (_how, goOn) => {
      let answer!: (res: Response) => void;
      const chat = await links(`[Garden](${folder})`, "t-gone", () => new Promise((resolve) => (answer = resolve)));
      onTestFinished(() => setFront([]));
      await chat.tap();
      act(goOn);
      await act(async () => answer(list()));
      expect(lastShown("t-gone")).toBeUndefined();
      expect(chat.went).toEqual([]);
    });

    it("keeps one bot's folder one tab on a phone, and two bots' folders of one name two", async () => {
      const chat = await links(`[Garden](${folder})`, "t-twins", list, { line: { pine: "pine" } });
      for (const row of ["maple", "maple-again", "pine"]) {
        await chat.draw(row);
        await chat.tap();
      }
      expect(chat.asked.map((search) => new URLSearchParams(search).get("row"))).toEqual([null, null, "pine"]);
      expect(paneTabs("t-twins")).toHaveLength(2);
      act(() => closeAllTabs("t-twins"));
    });

    it("a folder this PC won't list says it could not open", async () => {
      const { host, root } = await mount(folder, 404, "t-refused");
      try {
        expect(lastShown("t-refused")).toBeUndefined();
        expect(host.textContent).toContain("That folder could not be opened");
      } finally {
        await act(async () => root.unmount());
      }
    });

    it("a retry after a refusal hides the desktop note while it lists again", async () => {
      const { host, root } = await mount(folder, 404, "t-retry");
      try {
        let answer!: (res: Response) => void;
        vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))));
        await act(async () => host.querySelector("button")!.click());
        expect(host.textContent).not.toContain("Files open in the desktop app");
        await act(async () => answer(new Response(JSON.stringify({ files, more: 0 }))));
        expect(lastShown("t-retry")?.path).toBe(folder);
      } finally {
        await act(async () => root.unmount());
      }
    });

    it("lists a folder once for a double tap", async () => {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).includes("/linked-folder?")
        ? new Response(JSON.stringify({ files, more: 0 }))
        : new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      try {
        await act(async () => root.render(createElement(ChatMarkdown, { text: `[showcase-1111](${folder})`, threadId: "t1" })));
        await act(async () => {
          host.querySelector("button")!.click();
          host.querySelector("button")!.click();
        });
        expect(vi.mocked(fetch).mock.calls.filter(([input]) => String(input).includes("/linked-folder?"))).toHaveLength(1);
      } finally {
        await act(async () => root.unmount());
      }
    });

    it("a backslash folder link in angle brackets opens too", async () => {
      const windows = String.raw`C:\Users\alice\Desktop\projects\showcase-1111`;
      const { root } = await mount(`<${windows}>`);
      try {
        expect(fetch).toHaveBeenCalledWith(`/api/threads/t1/linked-folder?path=${encodeURIComponent(windows)}`);
        expect(lastShown("t1")?.path).toBe(windows);
      } finally {
        await act(async () => root.unmount());
      }
    });

    it("desktop folder link still opens explorer", async () => {
      const openFile = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(window, "ogb", { configurable: true, value: { openFile } });
      vi.stubGlobal("fetch", vi.fn());
      const host = document.createElement("div");
      const root = createRoot(host);
      try {
        await act(async () => root.render(createElement(ChatMarkdown, { text: `[showcase-1111](${folder})`, threadId: "t-desktop" })));
        await act(async () => host.querySelector("button")!.click());
        expect(openFile).toHaveBeenCalledWith(folder, undefined);
        expect(fetch).not.toHaveBeenCalled();
        expect(lastShown("t-desktop")).toBeUndefined();
      } finally {
        await act(async () => root.unmount());
      }
    });
  });

  it("keeps the file name beside Open on PC", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/devices")) {
        return new Response(JSON.stringify({
          devices: [{ deviceId: "home-pc", name: "Home", host: "home.example", current: false }],
        }), { headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ deviceId: "home-pc" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }));
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ChatMarkdown, {
        text: "[clip.mp4](C:/clips/clip.mp4)",
        threadId: "t1",
      })));
      await act(async () => {
        await vi.waitFor(() => {
          expect(host.querySelector("[data-open-on-pc]")).not.toBeNull();
        });
      });
      expect(host.textContent).toContain("clip.mp4");
      expect(host.textContent).toContain("Open on Home");
      expect(host.querySelector("[data-open-on-pc]")?.getAttribute("target")).toBe("_blank");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  describe("a desktop link whose file is on another PC", () => {
    const file = "C:/Users/홍길동/문서/주간 보고서.docx";
    const missing = () => vi.fn().mockRejectedValue(new Error("That file no longer exists"));
    const invalid = () => vi.fn().mockRejectedValue(new Error("That file path is invalid"));
    const click = async (ogb: object | undefined, pc: { offline?: boolean; writer?: boolean; locale?: "en" | "ko"; pending?: boolean; link?: string; row?: string; gives?: (url: string) => Response | undefined } = {}) => {
      applyLocale(pc.locale ?? "en");
      if (ogb) Object.defineProperty(window, "ogb", { configurable: true, value: ogb });
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (pc.pending) return new Promise<Response>(() => {});
        if (String(input).includes("/api/devices")) {
          return new Response(JSON.stringify({ devices: [{ deviceId: "home-pc", name: "Home", host: "home.example", current: false, offline: pc.offline === true }] }));
        }
        const given = String(input).includes("&elsewhere=home-pc") ? pc.gives?.(String(input)) : undefined;
        if (given) return given;
        return new Response(JSON.stringify(pc.writer === false ? { error: "not found" } : { error: "not found", deviceId: "home-pc", row: pc.row }), { status: 404 });
      }));
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      try {
        await act(async () => root.render(createElement(ChatMarkdown, { text: `[주간 보고서.docx](${pc.link ?? "C:/Users/홍길동/문서/주간%20보고서.docx"})`, threadId: "t1" })));
        await act(async () => host.querySelector("button")!.click());
        return host.querySelector("button")!.nextElementSibling?.textContent;
      } finally {
        await act(async () => root.unmount());
        host.remove();
        applyLocale("en");
        Reflect.deleteProperty(window, "ogb");
        vi.unstubAllGlobals();
      }
    };

    it("fetches it from the PC that wrote the link when that PC is on", async () => {
      const openPeerFile = vi.fn().mockResolvedValue(undefined);
      expect(await click({ openFile: missing(), openPeerFile }, { writer: false })).toBe("That file no longer exists");
      expect(openPeerFile).not.toHaveBeenCalled();
      expect(await click({ openFile: missing(), openPeerFile })).toBeUndefined();
      expect(openPeerFile).toHaveBeenCalledWith("home.example", "t1", file);
    });

    it.each([["en", "This file is on Home."], ["ko", "이 파일은 Home에 있어요."]] as const)("says which PC has it in %s when that PC is off", async (locale, line) => {
      const openPeerFile = vi.fn();
      expect(await click({ openFile: missing(), openPeerFile }, { offline: true, locale })).toBe(line);
      expect(openPeerFile).not.toHaveBeenCalled();
    });

    it("opens it here once that PC hands it over: a page or PDF in the pane, a document in its app, a folder as its list", async () => {
      const openPeerFile = vi.fn().mockResolvedValue(undefined);
      closeAllTabs("t1");
      const has = (path: string) => `/api/threads/t1/linked-file?path=${encodeURIComponent(path)}&elsewhere=home-pc`;
      for (const [name, kind] of [["plan.pdf", "pdf"], ["site/index.html", "page"], ["notes.ts", "text"]] as const) {
        const path = `C:/Users/a/${name}`;
        expect(await click({ openFile: missing(), openPeerFile }, { link: path, gives: () => new Response("x") })).toBeUndefined();
        expect(lastShown("t1")).toEqual({ threadId: "t1", path, kind, src: has(path) });
      }
      expect(openPeerFile).not.toHaveBeenCalled();
      expect(await click({ openFile: missing(), openPeerFile }, { gives: () => new Response("x") })).toBeUndefined();
      expect(openPeerFile.mock.calls).toEqual([["", "t1", file, "home-pc"]]);
      const folder = "C:/Users/a/drawings";
      const listing = { files: [{ name: "one.png", path: `${folder}/one.png`, size: 3, modified: 1 }], more: 0 };
      expect(await click({ openFile: missing(), openPeerFile }, { link: folder, gives: (url) => url.includes("linked-folder") ? Response.json(listing) : undefined })).toBeUndefined();
      expect(lastShown("t1")).toEqual({ threadId: "t1", path: folder, kind: "folder", src: has(folder) });
      expect(openPeerFile).toHaveBeenCalledTimes(1);
      // Coming back to the chat, or starting Wink again, asks that PC nothing until its tab is tapped.
      expect(followPane("t1", false, false)).toBe("tools");
      expect(localStorage.getItem(PANE_TABS_KEY) ?? "").not.toContain("elsewhere");
    });

    it("takes the line that PC's bot wrote along, for a file and for a folder's files", async () => {
      closeAllTabs("t1");
      const from = (kind: string, path: string) => `/api/threads/t1/linked-${kind}?path=${encodeURIComponent(path)}`;
      const urls: string[] = [];
      const path = "C:/Users/a/site/index.html";
      await click({ openFile: missing() }, { link: path, row: "m2", gives: () => new Response("x") });
      expect(lastShown("t1")).toMatchObject({ path, src: `${from("file", path)}&row=m2&elsewhere=home-pc` });
      const folder = "C:/Users/a/drawings";
      await click({ openFile: missing() }, { link: folder, row: "m2", gives: (url) => { urls.push(url); return url.includes("linked-folder") ? Response.json({ files: [], more: 0 }) : undefined; } });
      expect(urls).toEqual([`${from("file", folder)}&row=m2&elsewhere=home-pc`, `${from("folder", folder)}&row=m2&elsewhere=home-pc`]);
    });

    it("opens it though the device list still calls that PC off", async () => {
      expect(await click({ openFile: missing(), openPeerFile: vi.fn() }, { link: "C:/Users/a/plan.pdf", offline: true, gives: () => new Response("x") })).toBeUndefined();
      expect(lastShown("t1")).toMatchObject({ path: "C:/Users/a/plan.pdf", kind: "pdf" });
    });

    it("says where it is without asking again once that PC gave no answer", async () => {
      const openPeerFile = vi.fn().mockResolvedValue(undefined);
      const urls: string[] = [];
      const gives = (url: string) => { urls.push(url); return Response.json({ error: "not found", deviceId: "home-pc", silent: true }, { status: 404 }); };
      expect(await click({ openFile: missing(), openPeerFile }, { gives })).toBe("This file is on Home.");
      expect(urls).toHaveLength(1);
      expect(openPeerFile).not.toHaveBeenCalled();
    });

    it("says which PC has it when the fetch fails or the desktop app is older", async () => {
      expect(await click({ openFile: missing(), openPeerFile: vi.fn().mockRejectedValue(new Error("That file could not be opened")) })).toBe("This file is on Home.");
      expect(await click({ openFile: missing() })).toBe("This file is on Home.");
    });

    it("runs the same check from a file card, and says why it can't open", async () => {
      const pdf = "C:/Users/a/report.pdf";
      const openPeerFile = vi.fn().mockResolvedValue(undefined);
      expect(await click({ openFile: missing(), openPeerFile }, { link: pdf })).toBeUndefined();
      expect(openPeerFile).toHaveBeenCalledWith("home.example", "t1", pdf);
      expect(await click({ openFile: missing(), openPeerFile: vi.fn() }, { link: pdf, offline: true })).toBe("This file is on Home.");
      expect(await click({ openFile: missing() }, { link: pdf, writer: false })).toBe("That file no longer exists");
    });

    it("keeps the reason that PC refused with", async () => {
      const openPeerFile = vi.fn().mockRejectedValue(new Error("That file is outside the bot's folder"));
      expect(await click({ openFile: missing(), openPeerFile })).toBe("That file is outside the bot's folder");
    });

    it("asks the PC that wrote a Windows path a Mac or Linux desktop calls invalid", async () => {
      const openPeerFile = vi.fn().mockResolvedValue(undefined);
      expect(await click({ openFile: invalid(), openPeerFile })).toBeUndefined();
      expect(openPeerFile).toHaveBeenCalledWith("home.example", "t1", file);
      expect(await click({ openFile: invalid(), openPeerFile: vi.fn() }, { offline: true })).toBe("This file is on Home.");
    });

    it("keeps a path invalid when no other PC wrote it or no PC may open it", async () => {
      const openPeerFile = vi.fn();
      expect(await click({ openFile: invalid(), openPeerFile }, { writer: false })).toBe("That link doesn't point to a file.");
      for (const link of ["C:/Users/a/notes.txt:secret", "//nas/share/notes.txt", "/C:/Users/a/notes.txt:secret"]) {
        expect(await click({ openFile: invalid(), openPeerFile }, { link }), link).toBe("That link doesn't point to a file.");
      }
      expect(openPeerFile).not.toHaveBeenCalled();
    });

    it.each([["en", "Checking this file..."], ["ko", "파일을 확인하는 중이에요..."]] as const)("answers a click in %s before the file check lands", async (locale, line) => {
      expect(await click(undefined, { pending: true, locale })).toBe(line);
    });
  });
});

it("renders the workspace-link chip through its saved attachment with the original filename", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const oldBridge = window.ogb;
  window.ogb = {} as NonNullable<typeof window.ogb>;
  try {
    await act(async () => root.render(createElement(ChatMarkdown, {
      threadId: "marketing",
      text: "[full 562-563.png](<C:/Home/workspace/full 562-563.png>)",
      savedPictures: { "C:/Home/workspace/full%20562-563.png": "published-picture.png" },
    })));
    const card = host.querySelector("[data-show-card]");
    expect(card?.textContent).toContain("full 562-563.png");
    expect(card?.querySelector("img")?.getAttribute("src")).toBe("/api/attachments/published-picture.png");
  } finally {
    await act(async () => root.unmount());
    window.ogb = oldBridge;
  }
});

it("shows a reply picture written by its saved address once its file lands", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ChatMarkdown, { text: "![late](/api/attachments/late.png)" })));
    await act(async () => host.querySelector("img")!.dispatchEvent(new Event("error")));
    await act(async () => window.dispatchEvent(new CustomEvent("orbit:picture-landed", { detail: "late.png" })));
    expect(host.querySelector("img")?.getAttribute("src")).toBe("/api/attachments/late.png?retry=1");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("GATE-C #4 makes zero extra image requests for unrelated picture arrivals", async () => {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected a loopback listener");
  const { port } = address;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const href = "/api/attachments/waiting-picture.png";
  const seen = new Set<string>();
  // Happy DOM does not load lazy images. Follow the rendered src and send the image its HTTP result.
  async function requestRenderedImage(): Promise<void> {
    const img = host.querySelector("img")!;
    const src = img.getAttribute("src")!;
    if (seen.has(src)) return;
    seen.add(src);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = get({ host: "127.0.0.1", port, path: src }, (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode));
      });
      request.on("error", reject);
    });
    await act(async () => img.dispatchEvent(new Event(status === 200 ? "load" : "error")));
  }
  try {
    await act(async () => root.render(createElement(ChatMarkdown, { text: `![waiting](${href})`, savedPictures: { [href]: "waiting-picture.png" } })));
    await requestRenderedImage();
    for (const name of ["other.png", "unrelated.gif", "also-unrelated.png"]) {
      await act(async () => window.dispatchEvent(new CustomEvent("orbit:picture-landed", { detail: name })));
      await requestRenderedImage();
    }
    expect(requests).toEqual([href]);
    await act(async () => window.dispatchEvent(new CustomEvent("orbit:picture-landed", { detail: "waiting-picture.png" })));
    await requestRenderedImage();
    expect(requests).toEqual([href, `${href}?retry=1`]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
