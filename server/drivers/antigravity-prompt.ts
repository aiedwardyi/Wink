import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

import { DATA_DIR } from "../config.ts";

// agy 1.5.32 allows 64,000 estimated tokens per user step (3 UTF-8 bytes each).
// Reserve 4,000 bytes for file instructions and another 8,000 for agy's wrappers.
export const AGY_INLINE_BYTES = 180_000;

export function makePromptDir(cwd: string): string {
  const project = realpathSync(cwd);
  for (const root of [tmpdir(), DATA_DIR]) {
    const path = relative(project, realpathSync(root));
    if (isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`)) {
      return mkdtempSync(join(root, "omb-agy-prompt-"));
    }
  }
  throw new Error("Gemini needs a private prompt folder outside the project.");
}

/** The caller owns the private directory for the whole turn, including retries. */
export function writePromptOverflow(dir: string, system: string | undefined, text: string): string {
  const header = ["Before answering, read these UTF-8 files in order, in ranges until complete. If a read fails, report it and stop."];
  const save = (name: string, label: string, content: string | Buffer) => {
    const file = join(dir, name);
    writeFileSync(file, content, { mode: 0o600, flag: "wx" });
    header.push(`${label}: ${file}`);
  };
  if (system) save("system.txt", "System instructions and context", system);
  const bytes = Buffer.from(text);
  let split = Math.max(0, bytes.length - AGY_INLINE_BYTES);
  // Move past any UTF-8 continuation bytes, keeping both halves independently readable.
  while ((bytes[split] & 0xc0) === 0x80) split++;
  if (split) save("prefix.txt", "Start of the following text, which may include the start of the latest message", bytes.subarray(0, split));
  header.push(split ? "The text continues immediately below." : "User text follows.");
  const prompt = header.join("\n") + "\n\n" + bytes.toString("utf8", split);
  if (Buffer.byteLength(prompt) > AGY_INLINE_BYTES + 4_000) throw new Error("Gemini prompt file paths are too long.");
  return prompt;
}
