import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

import type { Message } from "./store.ts";
import { answers, api, dir, end, held, home, hostSays, idle, lead, letGo, newBot, newGroup, nova, prompts, teammate, until } from "./testing/report-wake-host.ts";

const gate = (name: string) => join(home, "holds", name);
const scripted = (id: string) => api(`bots/${id}`, "PATCH", { modelSelection: { instanceId: "scripted", model: "claude-fake" } });
const reads = (name: string) => writeFileSync(gate(name) + ".read", "");
const mounted = new Map<string, string[]>();
/** What a held turn may use. An engine's config file is gone after its first turn, so what it mounted is kept. */
const tools = (name: string) => until(() => {
  const { argv } = JSON.parse(readFileSync(gate(name) + ".argv", "utf8")) as { argv: string[] };
  const after = (flag: string) => argv.includes(flag) ? argv[argv.indexOf(flag) + 1]! : "";
  const config = after("--mcp-config");
  if (!mounted.has(config)) {
    const { mcpServers } = JSON.parse(readFileSync(config, "utf8"));
    mounted.set(config, [...Object.keys(mcpServers).sort(), mcpServers.agents?.env.OMB_READ_ONLY_TURN ?? "works"]);
  }
  return { off: after("--disallowedTools"), sources: after("--setting-sources"), wink: mounted.get(config) };
});
const texts = async (threadId: string) => ((await api(`threads/${threadId}/messages`)).messages as Message[])
  .filter((row) => row.role === "bot" && row.kind === "text" && row.text && !row.comm).map((row) => row.text);

it("answers a missed line with every tool and takes the next order into that turn", async () => {
  const bot = await newBot("Pokkey");
  await scripted(bot.id);
  const say = (text: string) => api(`bots/${bot.id}/messages`, "POST", { text });
  answers("");
  await say("Make the long film hold:film");
  const film = await held("film");
  const all = await tools("film");
  expect(all.off).not.toContain("Bash");
  expect(await say("Cut the intro too hold:intro")).toMatchObject({ steered: true });
  reads("film");
  letGo(film);
  expect(await tools("intro")).toEqual(all);
  expect(await say("Then open the file")).toMatchObject({ steered: true });
  reads("intro");
  answers("Both are done.");
  writeFileSync(gate("intro"), "");
  await idle();
  expect(await texts(bot.threadId)).toEqual(["Both are done."]);
  expect(prompts().filter((text) => text.includes("Then open the file"))).toHaveLength(1);
});

it("answers a missed line in a group with every tool", async () => {
  const group = await newGroup("Film");
  await scripted(lead.id);
  teammate(group, "Petra", true);
  const robin = teammate(group, "Robin");
  const bot = await nova(group, "Petra");
  answers("Nothing new.");
  await hostSays(group, "@Lead what is new? hold:plain");
  const plain = await held("plain");
  const all = await tools("plain");
  expect(all.off).not.toContain("Bash");
  await end(plain);
  answers("");
  await bot("@Lead check the files hold:files", await robin("@Nova have Lead check the files"));
  const files = await held("files");
  await hostSays(group, "@Lead fix the title too hold:title");
  reads("files");
  letGo(files);
  expect(await tools("title")).toEqual(all);
  answers("Fixed.");
  writeFileSync(gate("title"), "");
  await idle();
});

it("gives the owner's order a turn of its own while a guest's question runs without tools", async () => {
  const group = await newGroup("Mix");
  await scripted(lead.id);
  const guest = teammate(group, "Gil");
  const db = new DatabaseSync(join(dir, "rooms.db"), { timeout: 5_000 });
  db.prepare("UPDATE people SET works = 0 WHERE name = 'Gil'").run();
  db.close();
  answers("Here.");
  await guest("@Lead where is the plan? hold:plan");
  const plan = await held("plan");
  expect((await tools("plan")).off).toContain("Bash");
  await hostSays(group, "@Lead fix the title now hold:now");
  reads("plan");
  letGo(plan);
  await until(() => expect(existsSync(gate("now") + ".argv")).toBe(true));
  const own = await tools("now");
  expect(own.off).not.toContain("Bash");
  expect(own.wink).toContain("works");
  writeFileSync(gate("now"), "");
  await idle();
});
