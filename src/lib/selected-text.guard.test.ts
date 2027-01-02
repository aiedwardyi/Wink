import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// A leading "!" only asks whether anything is selected.
const RAW_COPY = /(?<!!)\b(?:window|document)\.getSelection\(\)[?!]?\.toString\(\)/;

it("the scanner flags a raw copy and passes an empty check", () => {
  expect(RAW_COPY.test('setMenu({ text: window.getSelection()?.toString() ?? "" })')).toBe(true);
  expect(RAW_COPY.test("if (!window.getSelection()?.toString()) focus();")).toBe(false);
});

it("chat copies take their text from selectedText", () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), "..");
  const found = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
    .flatMap((name) => readFileSync(join(src, name), "utf8").split("\n").flatMap((line, i) => RAW_COPY.test(line) ? [`${name.replaceAll("\\", "/")}:${i + 1}`] : []));
  expect(found, "Copy with selectedText() from @/lib/selected-text: the raw selection leaves out the numbers of a numbered list").toEqual([]);
});
