import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { VisitorFile } from "../../shared/visitors";
import { besideWords, Markdown, Plain, webHref } from "./Markdown";
import type { Room } from "./room";

const room = { pictures: { get: async () => "" } } as unknown as Room;
const bot = (text: string, files?: VisitorFile[]) => renderToStaticMarkup(createElement(Markdown, { text, files, room, onShow: () => {} }));
const file = (name: string, type = "image/png"): VisitorFile => ({ id: `id-${name}`, name, type, bytes: 9 });
const person = (text: string) => renderToStaticMarkup(createElement(Plain, { text }));

describe("what a bot wrote", () => {
  it("draws lists, tables and code", () => {
    const html = bot("# Menu\n\n- **A** dark\n- B\n\n1. one\n\n| Item | Won |\n| :-- | --: |\n| Tea | 5 |\n\n```js\nlet a = 1 < 2;\n```\n\n~~old~~ `x`");
    for (const part of ["<ul>", "<strong>A</strong>", "<ol start=\"1\">", "<table>", "<th", "<td", "<pre", "let a = 1 &lt; 2;", "<del>old</del>", "<code>x</code>", "role=\"heading\""]) expect(html).toContain(part);
  });

  it.each([
    "<img src=x onerror=alert(1)>", "<script>alert(1)</script>", "<iframe src='https://evil.example'></iframe>", "<style>*{display:none}</style>",
    "a <b onclick='x()'>b</b>", "<svg onload=alert(1)>", "<a href='javascript:alert(1)'>x</a>",
  ])("shows html as words: %s", (text) => {
    const html = bot(text);
    expect(html).not.toMatch(/<(img|script|iframe|style|b|svg)\b/);
    expect(html).not.toMatch(/<a [^>]*href="(?!https?:)/);
    expect(html).toContain("&lt;");
  });

  it("loads no picture from an address", () => {
    for (const text of ["![menu](https://evil.example/p.png)", "![menu][1]\n\n[1]: https://evil.example/p.png", "[![menu](https://evil.example/p.png)](https://evil.example)"]) {
      expect(bot(text)).not.toMatch(/<img|<picture|url\(/);
    }
  });

  it("draws the group's picture where the words show it", () => {
    const files = [file("a.png"), file("my b.png"), file("c.png"), file("notes.pdf", "application/pdf")];
    const text = "![Layout A](a.png)\n\nor ![B](drafts/my%20b.png) and ![gone](old.png), [notes](notes.pdf)\n\n![Layout A][1]\n\n[1]: a.png";
    const html = bot(text, files);
    expect(html.match(/class="picture" aria-label="[^"]*"/g)).toEqual(["Layout A", "B", "Layout A"].map((name) => `class="picture" aria-label="Picture ${name}"`));
    expect(html).toContain(" and gone, ");
    expect(besideWords(text, files).map((each) => each.name)).toEqual(["c.png", "notes.pdf"]);
  });

  it("leaves a web picture and the words of a web link as they are, also when a file has that name", () => {
    for (const text of ["![x](https://evil.example/a.png)", "[![x](a.png)](https://cafe.example)"]) {
      expect(bot(text, [file("a.png")])).not.toContain("picture");
      expect(besideWords(text, [file("a.png")])).toHaveLength(1);
    }
  });

  it.each(["javascript:alert(1)", "file:///C:/Users", "data:text/html,x", "vscode://file/x", "wink://open", "ms-settings:", "//evil.example", "C:\\Users\\a", "/etc/passwd", "mailto:a@b.co", " javascript:alert(1)", "java\nscript:alert(1)"])("makes no link of %s", (address) => {
    expect(webHref(address)).toBeNull();
    expect(bot(`[here](<${address.replace("\n", "")}>)`)).not.toContain("<a ");
  });

  it("opens a web address in a new tab and tells it nothing", () => {
    for (const html of [bot("[site](https://cafe.example/menu)"), bot("see https://cafe.example/menu"), person("see https://cafe.example/menu.")]) {
      expect(html).toContain('href="https://cafe.example/menu"');
      expect(html).toContain('target="_blank" rel="noopener noreferrer"');
    }
  });

  it("puts no link into a link", () => {
    expect(bot("[https://a.example](https://b.example)").match(/<a /g)).toHaveLength(1);
  });
});

describe("what a person wrote", () => {
  it("stays the words they typed", () => {
    expect(person("**B** please <b>now</b> ![x](https://a.example/p.png)")).toMatch(/^\*\*B\*\* please &lt;b&gt;now&lt;\/b&gt; !\[x\]\(<a /);
    expect(person("C:\\Users\\me and \\\\server\\share and file:///x")).not.toContain("<a ");
  });
});
