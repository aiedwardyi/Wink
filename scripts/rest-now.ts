// Puts one rest plan (server/note-rest-plan.ts) in from a file, as a night would: for a bot's first night.
// node scripts/rest-now.ts <bot folder, .../workspaces/<bot id>> <plan.json>
// For a bot dream-live.json sets to practice it only says what it would do. A choice changed after the plan file was saved stays.
import { readFileSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { z } from "zod";

const itemSchema = z.object({ kind: z.enum(["pick", "note"]), id: z.string(), text: z.string(), why: z.enum(["go-ahead", "small-unused"]), lastUsed: z.string().optional() });
const planSchema = z.object({ rest: z.array(itemSchema), back: z.array(itemSchema) });

const [folder, file] = process.argv.slice(2).map((path) => resolve(path));
if (!folder || !file || basename(dirname(folder)) !== "workspaces" || !statSync(folder).isDirectory()) throw new Error("usage: node scripts/rest-now.ts <data folder>/workspaces/<bot id> <plan.json>");
const dataDir = dirname(dirname(folder));
const botId = basename(folder);
const plan = planSchema.parse(JSON.parse(readFileSync(file, "utf8")));
// read by server/config.ts at import, so it is set before the night job loads
process.env.OMB_DATA_DIR = dataDir;
const { createMemorySleep } = await import("../server/memory-sleep.ts");
const { dreamsLive } = await import("../server/note-rest.ts");

const sleep = createMemorySleep({ dataDir, bots: () => [], live: (id) => dreamsLive(id, dataDir), enabled: () => true, busy: () => false, changed: () => {} });
const done = sleep.rest(botId, plan, statSync(file).mtimeMs);
const some = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;
if (!done) console.log("Nothing in this plan can rest or load again.");
else {
  const { goAheads, choices, notes, back, beforeBytes, afterBytes } = done.rest;
  console.log(`${done.live ? "Resting now" : "Practice, nothing changed. It would rest"}: ${some(goAheads, "go-ahead")}, ${some(choices, "small choice")}, ${some(notes, "small note")}; ${back} load again (${Math.round(beforeBytes / 1024)} to ${Math.round(afterBytes / 1024)} KB).`);
}
sleep.dispose();
