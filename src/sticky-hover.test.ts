import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "tailwindcss";
import { expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sheets = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((each) =>
  each.isDirectory() ? sheets(join(dir, each.name)) : each.name.endsWith(".css") ? [join(dir, each.name)] : []);

// Touch browsers keep :hover on the last tapped element, so a hover look stays lit until the next tap elsewhere.
// Samsung phones also answer yes to (hover: hover), so the pointer has to be fine as well.
const RULE = "a hover look belongs inside @media (hover: hover) and (pointer: fine)";
const GATE = /^@media (?!not\b)(?:[^,]+ and )?\(\s*hover\s*:\s*hover\s*\) and \(\s*pointer\s*:\s*fine\s*\)$/;
const ungated = (css: string) => {
  const found: string[] = [];
  const stack: string[] = [];
  let text = "";
  for (const char of css.replace(/\/\*[\s\S]*?\*\//g, "")) {
    if (char === "{") {
      const prelude = text.trim();
      if (prelude.includes(":hover") && !prelude.startsWith("@") && !stack.some((each) => GATE.test(each))) found.push(prelude);
      stack.push(prelude);
      text = "";
    } else if (char === "}") { stack.pop(); text = ""; }
    else if (char === ";") text = "";
    else text += char;
  }
  return found;
};

// The published sign-in page still has these two. Its fix goes online with the next website update, and this list goes then.
const PUBLISHED = [".list button:not(.last):hover:not(:disabled)::before, .list button:not(.last):hover:not(:disabled)::after", ".list button:hover:not(:disabled)"]
  .map((rule) => `${join("site", "signin", "signin.css")}: ${rule}`);

it("hover looks apply only where a fine pointer can hover", () => {
  const found = ["src", "site"].flatMap((dir) => sheets(join(root, dir))).flatMap((file) => ungated(readFileSync(file, "utf8")).map((rule) => `${relative(root, file)}: ${rule.replace(/\s+/g, " ")}`));
  expect(found, RULE).toEqual(PUBLISHED);
});

it("Tailwind's hover:, group-hover: and peer-hover: follow the same rule", async () => {
  const override = readFileSync(join(root, "src/styles.css"), "utf8").match(/^@custom-variant hover \{[\s\S]*?^\}/m)?.[0] ?? "";
  // classes the app has already, since the build takes its class names from tests too
  const names = ["hover:underline", "group-hover:hidden", "group-hover/row:opacity-100", `peer-${"hover:underline"}`];
  const css = (await compile(`${override}\n@tailwind utilities;`)).build(names);
  expect(css.match(/:hover/g), RULE).toHaveLength(names.length);
  expect(ungated(css), `${RULE}; src/styles.css sets it with @custom-variant hover`).toEqual([]);
});

it("the scanner flags a bare hover and passes a gated one", () => {
  expect(ungated(".a:hover { color: red; }")).toEqual([".a:hover"]);
  expect(ungated("@media (hover: hover) and (pointer: fine) { .a:hover { color: red; } }")).toEqual([]);
  expect(ungated("@media (hover: hover) { .a:hover { color: red; } }")).toEqual([".a:hover"]);
  expect(ungated("@media (pointer: coarse) { .a:hover { color: red; } }")).toEqual([".a:hover"]);
});
