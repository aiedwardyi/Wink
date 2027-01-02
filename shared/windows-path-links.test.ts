import { fromMarkdown } from "mdast-util-from-markdown";
import { describe, expect, it } from "vitest";
import { windowsPathLinks } from "./windows-path-links";

const urls = (text: string): string[] => {
  const found: string[] = [];
  const walk = (node: { type: string; url?: string; children?: unknown[] }) => {
    if (node.type === "link" || node.type === "image") found.push(node.url!);
    for (const child of node.children ?? []) walk(child as typeof node);
  };
  walk(fromMarkdown(text, { mdastExtensions: [windowsPathLinks] }));
  return found;
};

describe("windows path links", () => {
  it.each([
    "C:\\w\\pic.png",
    "C:/w/.orbit/pic.png",
    "C:\\w\\id\\.shots\\dot.png",
    "C:\\w\\id\\_out\\u.png",
    "C:\\w\\id\\-dash\\d.png",
    "<C:\\Users\\me\\.orbit\\pic.png>",
    "<C:\\My Drive\\bots\\pic.png>",
    "C:/bot/Export(final)/chart.png",
    "C:/bot\\.orbit\\chart.png",
    "C:/bot\\_plots\\chart.png",
    "<C:/bot\\-runs\\chart.png>",
    "C:/bot\\rel\\chart.png",
    "C:/bot\\!plots\\chart.png",
    "C:/bot\\[plots]\\chart.png",
    "C:\\bot\\[draft]\\chart.png",
    "C:\\Users\\me\\.orbit\\(x\\clip.mp4",
    "<C:\\bot\\leaf\\(final).png>",
    "<C:\\bot\\files\\(final) notes.txt>",
    "<C:\\bot\\files\\(final)\\notes.txt>",
    "C:/bot/weekly\\_report/weekly.png",
  ])("keeps %s as written in a link and a picture", (target) => {
    const path = target.replace(/^<(.*)>$/, "$1");
    expect(urls(`[x](${target}) ![x](${target})`)).toEqual([path, path]);
  });
});
