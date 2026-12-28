import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// Every place that sends a line for the person, in the order of the file. "own": their keys or voice, or the box, whose `keep` has its marks.
const ROADS: Record<string, Array<"own" | "button">> = {
  "components/CallView.tsx": ["own"],
  "components/ChatBubble.tsx": ["button"],
  "components/CodePrs.tsx": ["button"],
  "components/Composer.tsx": ["own", "own", "own", "own", "own", "own"],
  "components/GroupCallView.tsx": ["own"],
  "components/GroupView.tsx": ["button", "button"],
  "components/SameBotSession.tsx": ["own"],
  "components/StartCard.tsx": ["button", "button"],
  "glass/GlassApp.tsx": ["own"],
  "lib/point-ask.ts": ["own", "own"],
  "state/store.tsx": ["button", "button", "own"],
};
// `pasted` says it to the PC; a card's or a list's choice the PC knows by its id.
const SAYS_BUTTON = /\b(?:pasted|cardId|pickOf):/;

it("every road into a send says whether the person typed the words", () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), "..");
  const found: Record<string, string[]> = {};
  for (const name of readdirSync(src, { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(name) || /\.test\.tsx?$/.test(name)) continue;
    const text = readFileSync(join(src, name), "utf8");
    const roads = [...text.matchAll(/\b(?:dispatch|wrapped)\(\{\s*type: "send(?:Group)?",/g)];
    if (roads.length) found[name.replaceAll("\\", "/")] = roads.map(({ index }) => text.slice(index, index + 400));
  }
  expect(Object.fromEntries(Object.entries(found).map(([name, roads]) => [name, roads.length])),
    "a new road into a send: add it to ROADS as \"own\" (typed or spoken) or \"button\", and give a button's words `pasted: TAPPED`, or an alarm goes on without Confirm")
    .toEqual(Object.fromEntries(Object.entries(ROADS).map(([name, roads]) => [name, roads.length])));
  for (const [name, roads] of Object.entries(ROADS)) {
    roads.forEach((road, i) => { if (road === "button") expect(found[name]![i], name).toMatch(SAYS_BUTTON); });
  }
});
