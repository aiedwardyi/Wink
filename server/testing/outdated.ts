import { OUTDATED_HEAD } from "../memory-pass.ts";

type Taker = (prompt: string, ...rest: any[]) => Promise<string>;

/** A note-taker whose second look answers every pair with `verdict`, apart from what the test scripts and counts. */
export function outdates<T extends Taker | null>(generate: T, verdict: (pair: string) => string = () => "no"): T {
  if (!generate) return generate;
  const taker = async (prompt: string, ...rest: unknown[]) => prompt.startsWith(OUTDATED_HEAD)
    ? JSON.stringify(Object.fromEntries([...prompt.matchAll(/^(\d+)\. (OLD: .*\n {3}NEW: .*)$/gm)].map(([, at, pair]) => [at, { both: verdict(pair!) }])))
    : generate(prompt, ...rest);
  return Object.assign(taker, generate) as T;
}
