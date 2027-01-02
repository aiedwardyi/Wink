import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
const tui = readFileSync(new URL("./tui.css", import.meta.url), "utf8");
const html = readFileSync(new URL("../../index.html", import.meta.url), "utf8");

describe("TUI type", () => {
  it.each([
    ["tui", "Inconsolata", ["200 900"], "inconsolata"],
    ["tui-black", "Ubuntu Mono", ["400", "700"], "ubuntu"],
    ["tui-amber", "Share Tech Mono", ["400"], "sharetechmono"],
    ["tui-ice", "M PLUS 1 Code", ["100 700"], "mplus1code"],
    ["tui-slate", "Anonymous Pro", ["400", "700"], "anonymouspro"],
    ["tui-smoke", "NanumGothicCoding", ["400", "700"], "nanumgothiccoding"],
  ] as const)("gives only %s the %s face and keeps the Korean fallback", (skin, family, weights, license) => {
    const body = css.split(`[data-skin="${skin}"] {`)[1].split("}")[0];
    const stack = `--font-sans: "${family}", "Malgun Gothic", "Apple SD Gothic Neo"`;
    expect(body).toContain(stack);
    expect(css.split(stack)).toHaveLength(2);
    expect(html).not.toContain(family.replaceAll(" ", ""));
    const faces = [...tui.matchAll(/@font-face\s*\{([^}]+)\}/g)].map(([, rule]) => rule)
      .filter((rule) => rule.includes(`font-family: "${family}"`));
    expect(faces.map((rule) => rule.match(/font-weight: ([\d ]+);/)?.[1])).toEqual(weights);
    for (const face of faces) {
      expect(face).toMatch(/src: url\("\/fonts\/[\w-]+\.ttf"\) format\("truetype"\);/);
      expect(face).toContain("font-display: swap;");
    }
    const terms = readFileSync(new URL(`../../public/fonts/licenses/${license}.txt`, import.meta.url), "utf8");
    expect(terms).toContain(license === "ubuntu" ? "UBUNTU FONT LICENCE Version 1.0" : "SIL OPEN FONT LICENSE Version 1.1");
  });

  it("uses the variable axes for TUI and Ice and keeps prompts stronger than commands", () => {
    expect(tui).toMatch(/:scope\[data-skin="tui"\]\s*\{[^}]*font-weight: 500;[^}]*font-variation-settings: "wdth" 106;/);
    expect(tui).toMatch(/:scope\[data-skin="tui-ice"\]\s*\{[^}]*font-weight: 450;/);
    expect(tui).toMatch(/\[data-orbit-message="user"\] \[data-orbit-message-content\]\s*\{[^}]*font-weight: 600;/);
    expect(tui).toMatch(/\.term-step,[^{}]*\{[^}]*font-size: 14px;/);
  });
});
