// Finding one row must not load its whole chat: a long one held the app for seconds.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const oneRow = /messagesFor\([^;\n]*\)\s*\.(?:find|findLast|some)\(\(?(\w+)\)? => \1\.id === /;

it("reads one row by its id without loading the chat", () => {
  expect(oneRow.test("store.messagesFor(chat.threadId).find((row) => row.id === wanted)?.card")).toBe(true);
  const files = readdirSync(here, { recursive: true, encoding: "utf8" }).filter((file) => /\.m?[jt]s$/.test(file) && !/\.test\.|^testing/.test(file));
  const found = files.flatMap((file) => readFileSync(join(here, file), "utf8").split("\n").flatMap((line, at) => (oneRow.test(line) ? [`${file}:${at + 1}`] : [])));
  expect(files.length).toBeGreaterThan(100);
  expect(found, "messagesFor loads every row of the chat; store.row(threadId, id) reads the one").toEqual([]);
});
