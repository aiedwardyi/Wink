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
    ["C:\\w\\pic.png", "C:\\w\\pic.png"],
    ["C:/w/.orbit/pic.png", "C:/w/.orbit/pic.png"],
    ["C:\\w\\id\\.shots\\dot.png", "C:\\w\\id\\.shots\\dot.png"],
    ["C:\\w\\id\\_out\\u.png", "C:\\w\\id\\_out\\u.png"],
    ["C:\\w\\id\\-dash\\d.png", "C:\\w\\id\\-dash\\d.png"],
    ["<C:\\Users\\me\\.orbit\\pic.png>", "C:\\Users\\me\\.orbit\\pic.png"],
    ["<C:\\My Drive\\bots\\pic.png>", "C:\\My Drive\\bots\\pic.png"],
    ["C:/bot/Export\\(final\\)/chart.png", "C:/bot/Export(final)/chart.png"],
    ["C:\\bot\\Export\\(final\\)\\chart.png", "C:\\bot\\Export(final)\\chart.png"],
    ["C:/bot/Export(final)/chart.png", "C:/bot/Export(final)/chart.png"],
    ["C:/bot/R&amp;D/chart.png", "C:/bot/R&D/chart.png"],
    ["C:\\bot\\R&amp;D\\chart.png", "C:\\bot\\R&D\\chart.png"],
    ["<C:/bot/R&#38;D/chart.png>", "C:/bot/R&D/chart.png"],
    ["C:/bot/R&#x26;D/chart.png", "C:/bot/R&D/chart.png"],
    ["C:/bot/R&D/chart.png", "C:/bot/R&D/chart.png"],
    ["C:/bot/R&bogus;D/chart.png", "C:/bot/R&bogus;D/chart.png"],
    ["C:/bot/R&#0;D/chart.png", "C:/bot/R&#0;D/chart.png"],
    ["C:/bot\\.orbit\\chart.png", "C:/bot\\.orbit\\chart.png"],
    ["C:/bot\\_plots\\chart.png", "C:/bot\\_plots\\chart.png"],
    ["<C:/bot\\-runs\\chart.png>", "C:/bot\\-runs\\chart.png"],
    ["C:/bot\\rel\\chart.png", "C:/bot\\rel\\chart.png"],
    ["C:/bot\\!plots\\chart.png", "C:/bot\\!plots\\chart.png"],
    ["C:/bot\\[plots]\\chart.png", "C:/bot\\[plots]\\chart.png"],
    ["C:\\bot\\[draft]\\chart.png", "C:\\bot\\[draft]\\chart.png"],
    ["C:\\Users\\me\\.orbit\\(x\\clip.mp4", "C:\\Users\\me\\.orbit(x\\clip.mp4"],
    ["<C:\\bot\\leaf\\(final).png>", "C:\\bot\\leaf(final).png"],
    ["<C:\\bot\\files\\(final)\\notes.txt>", "C:\\bot\\files\\(final)\\notes.txt"],
    ["C:\\bot\\literal\\R&amp;D\\chart.png", "C:\\bot\\literal\\R&D\\chart.png"],
    ["C:/bot/weekly\\_report/weekly.png", "C:/bot/weekly\\_report/weekly.png"],
  ])("reads %s as %s in a link and a picture", (target, path) => {
    expect(urls(`[x](${target}) ![x](${target})`)).toEqual([path, path]);
  });
});
