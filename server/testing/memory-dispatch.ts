import { readFileSync } from "node:fs";
import ts from "typescript";

const lines = readFileSync(new URL("../index.ts", import.meta.url), "utf8").split("\n");
function line(fragment: string) {
  const found = lines.find((row) => row.includes(fragment));
  if (!found) throw new Error("Missing dispatch expression: " + fragment);
  return found.trim().replace(/\s*\+$/, "");
}

export const owner = line("const ownerTurn = ");
export const solo = ts.transpile([
  line("const memory = (held"),
  line("const turnMemory = "),
  line('tracePart("memory", turnMemory)'),
].join("\n"), { target: ts.ScriptTarget.ESNext });
export const room = line("memorySystemPrompt(bot.id, parallel,");
