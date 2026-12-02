import { PICKS_FILE, pickKey } from "../picks.ts";

export type NeededPick = { key: string; picked: string };

export const fixtureKey = (i: number) => `topic ${String(i).padStart(4, "0")} layout`;
export const fixturePick = (i: number) => `option ${i}: keep the panel where the user put it, with its words`;

/** A picks file of `count` current picks, oldest first: every 4th typed, every 4th a verified card tap, the rest unbound taps. */
export function pickTimeline(count: number): string {
  const blocks = Array.from({ length: count }, (_, i) => {
    const at = Date.UTC(2026, 0, 1) + i * 60_000;
    return [
      `## ${new Date(at).toISOString().slice(0, 16).replace("T", " ")} | ${fixtureKey(i)} | current`,
      `- Picked: ${fixturePick(i)}`,
      `- Said: "go with ${i}"`,
      `- At: ${at}`,
      ...(i % 4 ? ["- Tapped: yes"] : []),
      ...(i % 4 === 1 ? ["- Thread: t1", `- Message: m${i}`, `- Question: q${i}`, "- Binding: verified"] : []),
    ].join("\n");
  });
  return `# Decision timeline\n\n${blocks.join("\n\n")}\n`;
}

/** The current pick under `key` in the picks file, found the way a bot greps it: its heading names the key and says current. */
export function lookupPick(file: string, key: string): string | undefined {
  const lines = file.replace(/\r\n?/g, "\n").split("\n");
  const at = lines.findIndex((line) => {
    const heading = /^## .+? \| (.+) \| current\s*$/.exec(line);
    return heading !== null && pickKey(heading[1]!) === pickKey(key);
  });
  return at < 0 ? undefined : /^- Picked: (.*)$/.exec(lines[at + 1] ?? "")?.[1];
}

/** The needed picks a bot can neither read in its block, nor find by an exact lookup of a key the block shows, nor list with the "| current" search the block names. */
export function unrecalled(block: string, file: string, needed: readonly NeededPick[]): NeededPick[] {
  const named = block.includes(`on file in memory/${PICKS_FILE}`);
  const searched = block.includes(`search memory/${PICKS_FILE} for "| current" headings`);
  return needed.filter(({ key, picked }) => !(block.includes(key) && (block.includes(picked) || (named && lookupPick(file, key) === picked))) && !(searched && lookupPick(file, key) === picked));
}
