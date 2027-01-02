import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";

import { marker, read, until, asked, stop, chat } from "./testing/limit-wait-chat.ts";

it.each(["together", "during a reply", "out of accounts"])("continues three chats once each (%s)", async scenario => {
  const codex = scenario === "out of accounts";
  const h = await chat("claude", { group: true, alternatives: codex ? 0 : 1 });
  const prompts = (folder: string) => read(join(folder, "prompts")).trim().split("\n").filter(Boolean);
  const release = (folder: string, i: number) => writeFileSync(join(folder, "gate" + i), "");
  const target = h.profiles[0]?.home;
  await until(async () => expect(prompts(h.claude)).toHaveLength(3));
  release(h.claude, 0);
  if (scenario === "during a reply") {
    await until(async () => expect(h.turns().length || prompts(target).length).toBeGreaterThan(0));
    expect(h.turns()).toHaveLength(0);
    expect(prompts(target)).toHaveLength(1);
  }
  release(h.claude, 1);
  release(h.claude, 2);
  const states = async () => (await h.transcripts()).map(rows => rows.find(row => row.tool?.usageWait)?.tool?.usageWait?.state);
  await until(async () => {
    const current = await states();
    const sent = codex ? h.turns().length === 3 : h.turns().length > 0 || prompts(target).length === 3;
    expect(current.includes("manual") || current.includes("waiting") || sent).toBe(true);
  });
  if (!codex) expect(h.turns()).toHaveLength(0);
  const sent = codex ? h.turns() : prompts(target);
  expect(sent).toHaveLength(3);
  for (const i of [0, 1, 2]) {
    expect(sent.join("").split(marker + " hold:gate" + i)).toHaveLength(2);
    if (!codex) release(target, i);
  }
  await until(async () => expect(await states()).toEqual(["finished", "finished", "finished"]));
  for (const rows of await h.transcripts()) {
    expect(rows.filter(row => row.role === "user")).toHaveLength(1);
    expect(rows.filter(row => row.text === (codex ? "done from fake codex" : "hello from fake claude"))).toHaveLength(1);
  }
  if (!codex) expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskClaude).toBe(h.profiles[0].id);
}, 90_000);

it("resumes a waiting chat when Usage picks a Main with room", async () => {
  const h = await chat("claude", { alternatives: 1, full: true, spent: true });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  const slot = h.profiles[0];
  const window = { utilization: 4, resets_at: null };
  writeFileSync(join(slot.home, "usage.json"), JSON.stringify({
    rate_limits_available: true, rate_limits: { five_hour: window, seven_day: window },
  }));
  const cache = join(slot.home, ".claude.json");
  const config = JSON.parse(read(cache));
  config.cachedUsageUtilization.fetchedAtMs -= 60_000;
  writeFileSync(cache, JSON.stringify(config));
  await h.useMain(slot.id);
  await until(async () => expect(["finished", "manual"]).toContain(await h.wait()));
  expect(await h.wait()).toBe("finished");
  expect(read(join(slot.home, "prompts")).split(marker)).toHaveLength(2);
}, 60_000);

it("answers a line typed while a waiting chat gets ready to go on", async () => {
  const h = await chat("codex", { holdFolderCheck: true });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  // every turn checks the folders the bots work in
  const cwd = join(h.gates, "folder-check-hold");
  mkdirSync(cwd);
  const { bot } = z.object({ bot: z.object({ id: z.string() }) }).parse(await h.api("bots", "POST", { name: "Neighbor" }));
  await h.api("bots/" + bot.id, "PATCH", { cwd });
  rmSync(join(h.gates, "release"));
  h.usage(1);
  h.advance();
  await until(async () => expect(await h.wait()).toBe("dispatching"));
  await until(async () => expect((await h.current()).busy).toBe(true));
  await h.say("one more thing");
  await h.say("and the harbor map");
  writeFileSync(join(h.gates, "release"), "");
  await until(async () => expect((await h.rows()).filter(row => row.text === "done from fake codex")).toHaveLength(1));
  expect((await h.rows()).flatMap(row => row.role === "user" ? row.text : [])).toEqual([marker, "one more thing", "and the harbor map"]);
  expect(h.turns()).toHaveLength(2);
  expect(h.turns()[1]).toMatch(/one more thing[^]*and the harbor map/);
}, 90_000);

it("takes a weekly-only Claude login before Codex", async () => {
  const h = await chat("claude", { alternatives: 1, weekOnly: true });
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect(h.turns()).toHaveLength(0);
  expect(read(join(h.profiles[0].home, "prompts")).split(marker)).toHaveLength(2);
}, 60_000);

it("keeps a weekly-only reading through a live Claude event and restart", async () => {
  const h = await chat("claude", { weekOnly: true, spent: true });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  const file = join(h.dir, "rate-limits.json");
  await until(async () => expect(JSON.parse(read(file)).deskClaude.windows[0].usedPercent).toBe(100));
  await stop();
  const check = () => {
    expect(JSON.parse(read(file)).deskClaude).toMatchObject({ singleWindow: true, windows: [{ id: "seven_day", usedPercent: 100 }] });
    expect(JSON.parse(read(join(h.dir, "limit-waits.json"))).rows[0].requiredWindows).toEqual(["seven_day"]);
  };
  check();
  await h.boot();
  expect(await h.wait()).toBe("waiting");
  check();
}, 60_000);

it("resumes a saved Claude wait with an assumed five-hour window after a weekly reset", async () => {
  const h = await chat("claude", { weekOnly: true, spent: true });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  await stop();
  const file = join(h.dir, "limit-waits.json");
  const saved = JSON.parse(read(file));
  saved.rows[0].requiredWindows = ["five_hour", "seven_day"];
  writeFileSync(file, JSON.stringify(saved));
  const profile = join(h.claude, "fixture.json");
  writeFileSync(profile, JSON.stringify({ ...JSON.parse(read(profile)), FAKE_CLAUDE_MODE: "happy" }));
  h.advance();
  await h.boot();
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect((await h.rows()).filter(row => row.text === "hello from fake claude")).toHaveLength(1);
}, 60_000);

it("answers the waiting message once after Claude reports an expired login", async () => {
  const h = await chat("claude", { pinned: true, alternatives: 1, signedOutAt: 0 });
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect((await h.rows()).some(row => row.tool?.name === "error: Signed out")).toBe(true);
  await until(async () => expect((await h.rows()).filter(row => row.text === "hello from fake claude")).toHaveLength(1));
  expect([asked(h.claude), asked(h.profiles[0].home)]).toEqual([1, 1]);
  expect(h.turns()).toHaveLength(0);
}, 60_000);

it("keeps the sign-in error for Retry when no account can answer", async () => {
  const h = await chat("claude", { pinned: true, signedOutAt: 0, reserved: "codex:fixture@example.test" });
  await until(async () => expect((await h.current()).busy).toBe(false));
  expect((await h.rows()).flatMap(row => row.tool ?? [])).toEqual([{ name: "error: Claude is not signed in.", ok: false, signIn: true }]);
  expect(asked(h.claude)).toBe(1);
  expect(h.turns()).toHaveLength(0);
}, 60_000);

it("continues on the third Claude when the second returns a sign-in error after a limit", async () => {
  const h = await chat("claude", { pinned: true, alternatives: 2, signedOutAt: 1 });
  await until(async () => expect(["finished", "manual", "waiting"]).toContain(await h.wait()));
  expect(await h.wait()).toBe("finished");
  expect([h.claude, ...h.profiles.map(slot => slot.home)].map(asked)).toEqual([1, 1, 1]);
  expect((await h.rows()).filter(row => row.text === "hello from fake claude")).toHaveLength(1);
  expect(h.turns()).toHaveLength(0);
}, 60_000);

it("uses this PC's Claude on launch when the added Main signed out", async () => {
  const h = await chat("claude", { pinned: true, alternatives: 1, errors: [] });
  await until(async () => expect((await h.current()).busy).toBe(false));
  const { id, threadId } = await h.current();
  const main = h.profiles[0];
  await h.useMain(main.id);
  await stop();
  writeFileSync(join(main.home, "status.json"), JSON.stringify({ loggedIn: false, authMethod: "none" }));
  await h.boot(false);
  expect(await h.api(`bots/${id}/tasks/${threadId}/${main.id}/recover-account`, "POST")).toEqual({ switched: true });
  expect((await h.current()).modelSelection.instanceId).toBe("deskClaude");
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskClaude).toBeUndefined();
}, 60_000);

it.each(["limit", "sign-in"] as const)("keeps going when the next Claude reports room but returns a %s error", async refusal => {
  const h = await chat("claude", { alternatives: 2, pinned: true, refusal });
  await until(async () => expect(["finished", "manual", "waiting"]).toContain(await h.wait()));
  expect(await h.wait()).toBe("finished");
  expect(h.turns()).toHaveLength(0);
  for (const slot of h.profiles) expect(read(join(slot.home, "prompts")).split(marker)).toHaveLength(2);
  expect((await h.rows()).filter(row => row.text === "hello from fake claude")).toHaveLength(1);
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskClaude).toBe(h.profiles[1].id);
}, 60_000);
