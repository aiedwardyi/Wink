import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { sha8 } from "./memory-clean.ts";
import { parseResting } from "./note-rest.ts";
import { applyPicks, currentPicks } from "./picks.ts";
import { runTestNode } from "./testing/harness-auth.ts";
import { createFixtureHome } from "./testing/test-home.ts";

const SCRIPT = fileURLToPath(new URL("../scripts/rest-now.ts", import.meta.url));

it("puts one plan in from a file, and only says what it would do for a bot set to practice", async () => {
  const user = createFixtureHome("rest-now-");
  const home = join(user, ".orbit");
  const bot = join(home, "workspaces", "bot-1");
  mkdirSync(join(bot, "memory"), { recursive: true });
  const at = Date.now() - 40 * 24 * 60 * 60_000;
  const house = "Always keep the sidebar width at 240 px. " + "plain words ".repeat(40);
  const picks = applyPicks("", [{ kind: "pick", key: "Sidebar width", picked: "240 px", said: "240 px", at }, { kind: "pick", key: "House style", picked: house, said: house, at: at + 60_000 }])!.text;
  const id = currentPicks(picks).find(({ key }) => key === "Sidebar width")!.id;
  writeFileSync(join(bot, "memory", "decisions.md"), picks);
  writeFileSync(join(bot, "MEMORY.md"), "# Memory\n- Likes tea\n- Works in Lisbon\n");
  const plan = join(home, "plan.json");
  writeFileSync(plan, JSON.stringify({
    rest: [{ kind: "pick", id, text: "Sidebar width: 240 px", why: "small-unused" }, { kind: "note", id: sha8("- Likes tea"), text: "- Likes tea", why: "small-unused" }],
    back: [],
  }));
  const run = async () => {
    const { status, stdout, stderr } = await runTestNode([SCRIPT, bot, plan], { env: { ...process.env, HOME: user, USERPROFILE: user }, windowsHide: true });
    expect(status, stderr).toBe(0);
    return stdout;
  };
  writeFileSync(join(home, "dream-live.json"), JSON.stringify({ bots: { "bot-1": "dry" } }));
  expect(await run()).toMatch(/would/i);
  expect(existsSync(join(bot, "memory", "resting.md"))).toBe(false);
  expect(readFileSync(join(bot, "MEMORY.md"), "utf8")).toContain("- Likes tea");
  rmSync(join(home, "dream-live.json"));
  expect(await run()).toContain("1 small choice; 0 load again");
  expect(parseResting(readFileSync(join(bot, "memory", "resting.md"), "utf8"))![0]!.lines.map((line) => line.id)).toEqual([id]);
  expect(readFileSync(join(bot, "MEMORY.md"), "utf8")).toBe("# Memory\n- Likes tea\n- Works in Lisbon\n");
  expect(readFileSync(join(bot, "memory", "decisions.md"), "utf8")).toBe(picks);
  expect(existsSync(join(home, "memory-sleep.json"))).toBe(true);
}, 60_000);
