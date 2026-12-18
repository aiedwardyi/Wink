import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { OrbitMark } from "./OrbitMark";

const html = renderToStaticMarkup(createElement(OrbitMark, { size: 96 }));
const lower = html.toLowerCase();

describe("OrbitMark", () => {
  it("renders the Wink prompt artwork", () => {
    expect(html).toContain("<svg");
    expect(lower).toContain("#1f2747");
    expect(lower).toContain("#0a0e19");
    expect(lower).toContain("#ff4d9d");
    expect(lower).toContain("#ffd447");
    expect(lower).toContain('aria-label="wink"');
    expect(lower).toContain('d="m72 86 l122 128 l72 170"');
  });

  it("gives each instance its own gradient and filter ids", () => {
    const pair = renderToStaticMarkup(
      createElement("div", null, createElement(OrbitMark), createElement(OrbitMark)),
    );
    const ids = [...pair.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]);
    expect(ids.length).toBe(8);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("lifts the setup-screen marks with a tight shadow and keeps the default elsewhere", () => {
    expect(html).toContain("drop-shadow-[0_14px_32px_rgba(0,0,0,0.45)]");
    const tight = renderToStaticMarkup(createElement(OrbitMark, { shadow: "tight" }));
    expect(tight).toContain("drop-shadow-[0_2px_6px_rgba(0,0,0,0.18)]");
    expect(tight).not.toContain("0_14px_32px");
    const here = dirname(fileURLToPath(import.meta.url));
    for (const name of ["Onboarding.tsx", "OnboardingFinish.tsx"]) {
      const marks = readFileSync(join(here, name), "utf8").match(/<OrbitMark [^>]*\/>/g) ?? [];
      expect(marks.length).toBeGreaterThan(0);
      for (const mark of marks) expect(mark).toContain('shadow="tight"');
    }
  });

  it("drops the Peach Warm face artwork", () => {
    expect(lower).not.toContain("#2b1d1a");
    expect(lower).not.toContain("#ff9e64");
    expect(lower).not.toContain("#f8e8d0");
    expect(lower).not.toContain("<ellipse");
  });
});
