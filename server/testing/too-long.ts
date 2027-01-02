import { appendFileSync } from "node:fs";

/** FAKE_TOO_LONG={"over":<bytes>,"words":"<the engine's line>","log":<file>}: a fake engine refuses a longer prompt in its own words. The file gets every prompt. */
export function refusedAsTooLong(prompt: string | undefined): string | undefined {
  if (!process.env.FAKE_TOO_LONG || !prompt) return undefined;
  const { over, words, log } = JSON.parse(process.env.FAKE_TOO_LONG) as { over: number; words: string; log: string };
  appendFileSync(log, `${JSON.stringify(prompt)}\n`);
  return Buffer.byteLength(prompt) > over ? words : undefined;
}
