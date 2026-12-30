// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const css = readFileSync("src/styles.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const rules = [...css.matchAll(/([^{};]+)\{([^{}]*)\}/g)].filter(([, selector]) => selector!.includes('[data-skin="modal"] [data-orbit-transcript]'));

/** How far the number is moved down to meet the first line. */
function drop(row: Element) {
  let px = 0;
  for (const [, selector, body] of rules) {
    const own = selector!.split(/,\s*(?=\[data-skin)/).some((one) => one.trim().endsWith("::before") && row.matches(one.trim().replace("::before", "")));
    if (own) for (const [, size] of body!.matchAll(/(?:margin|padding)-top: ([\d.]+)rem/g)) px += Number(size) * 16;
  }
  return px;
}

const message = (who: string, quote = false) => `<div data-orbit-message="${who}"><div data-orbit-message-content>${quote ? "<div data-reply-quote></div>" : ""}Hi</div></div>`;
const row = (inside: string) => `<div data-mid="m">${inside}</div>`;
const run = '<div data-run="r"></div>';
const step = '<div data-mid="s"><div class="term-step"></div></div>';

it.each([
  ["a teammate", row(message("peer")), 10],
  ["a teammate in a joined group", `<div data-team-room-row>${message("peer").replace("<div", '<div data-mid="m" data-team-room-line')}</div>`, 10],
  ["a teammate with a quote", row(message("peer", true)), 16],
  ["an answer under folded steps", run + row(message("bot")), 10],
  ["an answer under a step", step + row(message("bot")), 10],
  ["an answer", row(message("bot")), 0],
  ["an answer with a quote", row(message("bot", true)), 6],
  ["my line", row(message("user")), 0],
  ["my line under steps", run + row(message("user")), 0],
  ["a teammate's question over its answer card", row(message("peer") + "<div></div>"), 0],
])("Modal puts the number level with the first line of %s", (_name, html, px) => {
  document.body.innerHTML = `<div data-skin="modal"><div data-orbit-transcript>${html}</div></div>`;
  expect(drop(document.querySelector("[data-orbit-transcript]")!.lastElementChild!)).toBe(px);
});
