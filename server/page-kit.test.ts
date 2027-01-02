import { describe, expect, it } from "vitest";
import { HUES, onFill, STATUS, withPageKit } from "./page-kit.ts";

const channel = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const full = (hex: string) => (hex.length === 4 ? `#${hex.slice(1).replace(/./g, "$&$&")}` : hex);
const luminance = (hex: string) => [1, 3, 5].reduce((sum, at, i) => sum + [0.2126, 0.7152, 0.0722][i] * channel(parseInt(full(hex).slice(at, at + 2), 16) / 255), 0);
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

describe("page kit", () => {
  it("puts text that reads at 4.5:1 on every solid fill, dark and light", () => {
    for (const hex of [...HUES.dark, ...HUES.light, ...STATUS.dark, ...STATUS.light]) expect(contrast(hex, onFill(hex)), hex).toBeGreaterThanOrEqual(4.5);
  });

  it("picks fill text for the skin's own status colors", () => {
    const page = withPageKit(Buffer.from('<html class="wink"><p>hi</p></html>'), new URLSearchParams({ good: "#0a7d32", warn: "#ffd166" }));
    expect(page?.toString()).toContain(":root{--good:#0a7d32;--on-good:#fff;--warn:#ffd166;--on-warn:#111318}");
  });

  it("gives a solid label's unseen dot no room", () => {
    const page = withPageKit(Buffer.from('<html class="wink"><p>hi</p></html>'), new URLSearchParams())!.toString();
    const gap = page.match(/\.tag \{[^}]*gap: ([^;]+);/)![1];
    expect(page).toContain(`.tag.fill::before { width: 0; margin-right: -${gap}; }`);
  });

  it("opts in on an exact wink class token, not a longer name that contains it", () => {
    const opts = (tag: string) => withPageKit(Buffer.from(tag), new URLSearchParams()) !== null;
    for (const tag of ['<html class="wink">', "<body class='dark wink'>", '<html class=" a  wink b ">', "<body class=wink>"]) expect(opts(tag), tag).toBe(true);
    for (const tag of ['<html class="wink-preview">', '<body class="not-wink">', "<html class='wink_x'>", "<body class=winks>", '<html data-class="wink">']) expect(opts(tag), tag).toBe(false);
  });

  it("keeps the doctype first when a page opens with comments", () => {
    const html = withPageKit(Buffer.from('<!-- built by a bot -->\n<!-- v2 -->\n<!DOCTYPE html><html class="wink"><p>hi</p></html>'), new URLSearchParams())?.toString() ?? "";
    expect(html.startsWith("<!-- built by a bot -->\n<!-- v2 -->\n<!DOCTYPE html><style data-wink-kit>")).toBe(true);
  });

  it("reads a page that opens with thousands of comments in linear time", () => {
    const started = performance.now();
    const html = withPageKit(Buffer.from(`${"<!-- x -->".repeat(5000)}<html class="wink"><body>Hi</body></html>`), new URLSearchParams())?.toString() ?? "";
    expect(performance.now() - started).toBeLessThan(100);
    expect(html.startsWith("<style data-wink-kit>")).toBe(true);
  });

  it("spaces siblings only under plain flow parents, so grid and flex items line up", () => {
    const css = withPageKit(Buffer.from('<html class="wink"></html>'), new URLSearchParams())?.toString() ?? "";
    const spaced = css.split("}").map((rule) => rule.split("{")).filter(([selector, body]) => selector.includes(" + ") && /margin/.test(body ?? ""));
    expect(spaced.length).toBeGreaterThan(0);
    for (const [selector] of spaced) {
      const parents = /^\s*:where\((.*)\) > /.exec(selector)?.[1].split(", ") ?? [selector.trim()];
      for (const parent of parents) expect(parent, `${selector.trim()}: scope it to body, main, article or an unclassed parent`).toMatch(/^(body|main|article|.+:not\(\[class\]\))$/);
    }
  });

  it("never sizes a label under the mouse by its parent", () => {
    const css = withPageKit(Buffer.from('<html class="wink"></html>'), new URLSearchParams())?.toString() ?? "";
    const hover = css.split("}").map((rule) => rule.split("{")).filter(([selector]) => /\.fill\b.*:hover/.test(selector));
    expect(hover.length).toBeGreaterThan(0);
    for (const [selector, body] of hover) expect(body, `${selector.trim()}: a percent is a whole flex row or timeline there; min-width: max-content opens only a cut-off label`).not.toMatch(/%|(^|[\s;])(width|height)\s*:/);
  });

  it("drops only the kit body frame when a page zeroes body margin or resets every element without its own width or padding", () => {
    const kits = (html: string, readStyle?: (href: string) => string | null) => {
      const out = withPageKit(Buffer.from(html), new URLSearchParams(), readStyle)?.toString() ?? "";
      const kit = out.slice(out.indexOf("<style data-wink-kit>"), out.indexOf("</style>"));
      return { framed: kit.includes("body { max-width: 1120px;") && kit.includes("body { padding-inline: 14px; }"), noFrame: !kit.includes("max-width: 1120px") && !kit.includes("body { padding-inline: 14px; }"), keepsRest: kit.includes("table { width: 100%;") && kit.includes(".card { padding: 12px 14px; }") };
    };

    for (const css of [
      "body { margin: 0; }",
      "body { margin: 0px 0; }",
      "html, body { margin: 0; padding: 0; }",
      "html, body { margin: 0; padding: 0; width: 100%; }",
      "* { margin: 0; padding: 0; box-sizing: border-box; }",
      "*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }",
      "body { /* note: reset */ margin: 0 !important; .hero { max-width: 1000px; padding: 24px; } }",
      '.a::after { content: "\\"}"; } .b::after { content: "\\\\"; } body { margin: 0; }',
      "@layer reset { body { margin: 0; } }",
      "body { margin-inline: 0; margin-block: 0; }",
    ]) {
      const res = kits(`<!doctype html><html class="wink"><style>${css}</style><body><main></main></body></html>`);
      expect(res.noFrame, css).toBe(true);
      expect(res.keepsRest, css).toBe(true);
    }

    expect(kits('<!doctype html><html class="wink"><body style="margin: 0"></body></html>').noFrame).toBe(true);
    expect(kits('<!doctype html><html class="wink"><link rel="stylesheet" href="site.css"><body></body></html>', (href) => href === "site.css" ? "body { margin: 0; }" : null).noFrame).toBe(true);
    const dataCss = `data:text/css;charset=utf-8;base64,${Buffer.from("body { margin: 0; }").toString("base64")}`;
    expect(kits(`<!doctype html><html class="wink"><link rel="stylesheet" href="${dataCss}"><body></body></html>`).noFrame).toBe(true);

    for (const css of [
      "",
      "* { box-sizing: border-box; }",
      "body { max-width: 1000px; margin: auto; padding: 12px; }",
      "body { margin: 0; max-width: 860px; padding: 20px; }",
      "body { margin: 0; max-width: 860px; }",
      "body { margin: 0; padding: 20px; }",
      "body { margin: 0 auto; }",
      "@media print { body { margin: 0; } }",
      "@media (max-width: 600px) { body { margin: 0; } }",
      ".card-body { margin: 0; } tbody { margin: 0; } body > div { margin: 0; } body.modal-open { margin: 0; }",
      "body { max-width: 1000px; margin: auto; padding: 12px; } * { margin: 0; padding: 0; }",
    ]) {
      const res = kits(`<!doctype html><html class="wink"><style>${css}</style><body><main></main></body></html>`);
      expect(res.framed, css || "(empty)").toBe(true);
    }

    expect(kits('<!doctype html><html class="wink"><!-- <style>body{margin:0}</style> --><script>const s = "<style>body{margin:0}</style>";</script><style media="print">body{margin:0}</style><body></body></html>').framed).toBe(true);
  });
});
