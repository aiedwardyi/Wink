import { describe, expect, it } from "vitest";

import { applyLocale } from "./i18n";
import { replyAuthor, replySnippet } from "./replies";
import type { Message } from "@/state/store";

const base: Message = { id: "m1", at: 1, role: "bot", kind: "text", text: "hello" };

describe("reply display", () => {
  it("uses human labels and member attribution", () => {
    expect(replyAuthor({ ...base, role: "user" })).toBe("You");
    expect(replyAuthor({ ...base, role: "user", from: { botId: "c", name: "Career", color: "pink" } })).toBe("Career");
    expect(replyAuthor({ ...base, from: { botId: "b", name: "Scout", color: "green" } })).toBe("Scout");
    expect(replyAuthor(base, "Mochi")).toBe("Mochi");
    expect(replyAuthor({ ...base, role: "user", author: { kind: "person", id: "mina", name: "Mina Park" } })).toBe("Mina Park");
    expect(replyAuthor({ ...base, role: "user", author: { kind: "person", id: `visitor-${"k".repeat(22)}`, name: "Kim (guest)" } })).toBe("Kim");
  });

  it("says you and an unnamed bot in the app's language", () => {
    applyLocale("ko");
    expect(replyAuthor({ ...base, role: "user" })).toBe("나");
    expect(replyAuthor(base)).toBe("봇");
    applyLocale("en");
    expect(replyAuthor(base)).toBe("A bot");
  });

  it("turns saved images into a readable bounded snippet", () => {
    expect(replySnippet('<attached-image path="/tmp/a.png" /> hi\nthere')).toBe("[image] hi there");
    expect(replySnippet('<attached-image path="/tmp/a.png" name="shop.png" /> hi')).toBe("[image] hi");
    expect(replySnippet("123456", 5)).toBe("1234…");
  });

  it("shows a link as its words, never the folder path behind it", () => {
    expect(replySnippet("Ready: [Shop text](C:/Users/mina/shop (new).md) and [the page](<C:/Users/mina/my page.html>). @Builder go")).toBe(
      "Ready: Shop text and the page. @Builder go",
    );
  });

  it("strips pasted-text wrapper tags from reply snippets", () => {
    expect(replySnippet('<pasted-text index="1">\nhello world quoted paste\n</pasted-text>')).toBe(
      "hello world quoted paste",
    );
  });

  it("converts attached-file tags to file labels in reply snippets", () => {
    expect(replySnippet('<attached-file path="/tmp/notes.txt" /> check this')).toBe("[file: notes.txt] check this");
    expect(replySnippet('hi <attached-file path="C:\\x\\b.mp4" name="a.mp4" size="5" />')).toBe("hi [file: a.mp4]");
  });
});
