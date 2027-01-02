import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { saveImage } from "./attachments.ts";
import { DATA_DIR } from "./config.ts";
import type { Message } from "./store.ts";
import { boot, end, home, listed, prompts, root, seed, settled, turnLog } from "./testing/start-recovery.ts";

const lines = ["Add MARK101", "No, add MARK102", "Add MARK103"] as const;
const marks = (text: string) => text.match(/MARK\d+/g) ?? [];
const configFile = join(DATA_DIR, "config.json");

async function heldChat(kind: "bots" | "groups" | "card" = "bots", prior?: string) {
  const modelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
  const { id, threadId, botId } = seed(store => {
    const bot = store.createBot({ name: "Blue", modelSelection }, { seedMessages: false });
    if (kind === "card") store.appendMessage(bot.threadId, { role: "bot", kind: "options", card: { askUser: true, staysOpen: true, title: "Palette", subtitle: "Which shade?", options: ["Blue", "Yellow"] } });
    if (kind !== "groups") return { id: bot.id, threadId: bot.threadId, botId: bot.id };
    const other = store.createBot({ name: "Green", modelSelection }, { seedMessages: false });
    const group = store.createGroup("Colors", [bot.id, other.id], false, undefined, { completed: true, defaultResponder: { kind: "member", botId: bot.id } });
    return { id: group.id, threadId: group.threadId, botId: bot.id };
  });
  const environment = { FAKE_CLAUDE_HOLD_DIR: home, FAKE_CLAUDE_PROMPT_LOG: turnLog, FAKE_CLAUDE_HOLD_TOOL: "1", FAKE_CLAUDE_DUMP: join(home, id + ".dump") };
  const config = { cli: join(root, "server", "testing", "fake-claude-cli.ts"), permissionMode: "bypassPermissions" };
  writeFileSync(configFile, JSON.stringify({ instances: { claude: { driver: "claudeAgent", environment, config } } }));
  const app = await boot();
  const send = (text: string, extra = {}) => app.call("POST", `${kind === "groups" ? kind : "bots"}/${id}/messages`, { threadId, text, ...extra });
  if (prior) {
    expect((await send(prior)).status).toBe(202);
    await vi.waitFor(async () => expect(await app.answers(id)).toBe(1), { timeout: 30_000 });
    await settled(app, id);
  }
  const gate = join(home, id);
  const start = "Make a list hold:" + id;
  expect((await send(start, { sendId: "send-start-line-0001" })).status).toBe(202);
  await vi.waitFor(() => expect(existsSync(gate + ".argv")).toBe(true), { timeout: 30_000 });
  return { app, id, botId, threadId, send, gate, start };
}

it.each([
  ["closed", false, false], ["closed", true, false], ["killed", false, false], ["killed", true, true],
] as const)("keeps three lines when Wink is %s before Claude reads them (middle send ID %s, second crash %s)", async (how, identified, twice) => {
  const { id, send, gate, start } = await heldChat();
  try {
    for (const [n, text] of lines.entries()) {
      const sendId = n === 1 && !identified ? undefined : `send-held-line-000${n}`;
      expect((await send(text, { sendId })).body.steered).toBe(true);
    }
    await vi.waitFor(() => expect(prompts().flatMap(marks)).toEqual(["MARK101", "MARK102", "MARK103"]));
    await end[how]();
  } finally {
    writeFileSync(gate, "");
  }
  const before = prompts().length;
  if (twice) {
    await boot("dropped:send-held-line-0000", "exit");
    const [queue] = JSON.parse(readFileSync(join(DATA_DIR, "queued-sends.json"), "utf8"));
    expect(queue.items.map((item: { text: string }) => item.text)).toEqual(lines.slice(1));
  }
  const next = await boot();
  await vi.waitFor(async () => expect(await next.answers(id)).toBeGreaterThan(0), { timeout: 30_000 });
  await settled(next, id);
  expect(prompts().slice(before).map(marks)).toEqual([["MARK101", "MARK102", "MARK103"]]);
  expect(await next.asked(id)).toEqual([start, ...lines]);
}, 120_000);

it.each([["No, ", 1], ["No, ", 2], ["", 1], ["", 2]])("gives Claude the unread line before the ones put behind the reply (%j, %i behind)", async (prefix, behind) => {
  const { app, id, send, gate, start } = await heldChat();
  const unread = prefix + "Fix the price first MARK202";
  const after = ["Export the draft MARK201", "Archive the draft MARK203"].slice(0, behind);
  try {
    const sentAfterId = (await app.find(id)).messages.find((row: Message) => row.text === start).id;
    for (const [n, text] of after.entries()) expect((await send(text, { sendId: `send-behind-line-000${n}`, sendSeq: n + 2, sentAfterId, deliver: "after" })).body.queued).toBe(true);
    expect((await send(unread, { sendId: "send-unread-line-0001", sendSeq: 4, sentAfterId, actedAt: Date.now() })).body.steered).toBe(true);
    await vi.waitFor(() => expect(prompts().flatMap(marks)).toEqual(["MARK202"]));
    await end.closed();
  } finally {
    writeFileSync(gate, "");
  }
  const before = prompts().length;
  const next = await boot();
  const resumed = () => prompts().slice(before).map(marks);
  await vi.waitFor(() => expect(resumed().flat().toSorted()).toEqual([unread, ...after].flatMap(marks).toSorted()), { timeout: 30_000 });
  await settled(next, id);
  expect(resumed()).toEqual([unread, ...after].map(marks));
  expect(await next.asked(id)).toEqual([start, unread, ...after]);
}, 120_000);

it.each([["reopens", "List the colors"], ["starts over", undefined]] as const)("tells Claude a line it had read only when the session %s", async (session, prior) => {
  const { id, send, gate, start } = await heldChat("bots", prior);
  try {
    const [first, ...rest] = lines;
    expect((await send(first, { sendId: "send-read-first-0000" })).body.steered).toBe(true);
    writeFileSync(gate + ".read-next", "");
    await vi.waitFor(() => expect(existsSync(gate + ".read-next")).toBe(false));
    await vi.waitFor(() => expect(readFileSync(join(DATA_DIR, "queued-sends.json"), "utf8")).not.toContain("send-read-first-0000"));
    for (const [n, text] of rest.entries()) expect((await send(text, { sendId: `send-later-line-000${n}` })).body.steered).toBe(true);
    await vi.waitFor(() => expect(prompts().flatMap(marks)).toEqual(["MARK101", "MARK102", "MARK103"]));
    await end.killed();
  } finally {
    writeFileSync(gate, "");
  }
  const before = prompts().length;
  const next = await boot();
  await vi.waitFor(async () => expect(await next.answers(id)).toBe(prior ? 2 : 1), { timeout: 30_000 });
  await settled(next, id);
  const launches = readFileSync(turnLog, "utf8").trim().split("\n").slice(before);
  expect(launches.map(line => JSON.parse(line).argv.includes("--resume"))).toEqual([session === "reopens"]);
  expect(prompts().slice(before).map(marks)).toEqual([session === "reopens" ? ["MARK102", "MARK103"] : ["MARK101", "MARK102", "MARK103"]]);
  expect(await next.asked(id)).toEqual([...(prior ? [prior] : []), start, ...lines]);
}, 120_000);

it.each([["Continue", false], ["Continue", true], ["a new line", false]] as const)("keeps unread lines after Stop, %s and a new session (restart after Stop: %s)", async (next, restarted) => {
  const held = await heldChat("bots", "List the colors");
  const { id, threadId, gate, start } = held;
  const unread = lines.slice(0, 2);
  let app = held.app;
  try {
    for (const [n, text] of unread.entries()) expect((await held.send(text, { sendId: `send-stopped-${id}-${n}` })).body.steered).toBe(true);
    await vi.waitFor(() => expect(prompts().flatMap(marks)).toEqual(["MARK101", "MARK102"]));
    expect((await app.call("POST", `bots/${id}/interrupt`, { threadId })).status).toBe(200);
    await settled(app, id);
  } finally {
    writeFileSync(gate, "");
  }
  if (restarted) {
    await end.closed();
    app = await boot();
  }
  const told = async (path: string, body: object) => {
    const [before, answers] = [prompts().length, await app.answers(id)];
    expect((await app.call("POST", `bots/${id}/${path}`, body)).status).toBe(202);
    await vi.waitFor(async () => expect(await app.answers(id)).toBeGreaterThan(answers), { timeout: 30_000 });
    await settled(app, id);
    return prompts().slice(before).map(marks);
  };
  const more = next === "Continue" ? [] : ["Go on"];
  expect(await (more.length ? told("messages", { threadId, text: more[0] }) : told(`tasks/${threadId}/resume`, {}))).toEqual([["MARK101", "MARK102"]]);
  expect((await app.call("PATCH", `bots/${id}`, { cwd: home })).status).toBe(200);
  expect(await told("messages", { threadId, text: "What is on the list?" })).toEqual([["MARK101", "MARK102"]]);
  expect(await app.asked(id)).toEqual(["List the colors", start, ...unread, ...more, "What is on the list?"]);
}, 120_000);

it("tells a new session each line once after Stop, Continue, Stop, Continue", async () => {
  const held = await heldChat("bots", "List the colors");
  const { id, threadId, send, gate, start } = held;
  const add = async (added: readonly string[]) => {
    const before = prompts().length;
    for (const text of added) expect((await send(text, { sendId: `send-twice-${id}-${marks(text)}` })).body.steered).toBe(true);
    await vi.waitFor(() => expect(prompts().slice(before).flatMap(marks)).toEqual(added.flatMap(marks)));
  };
  const stop = async () => {
    expect((await held.app.call("POST", `bots/${id}/interrupt`, { threadId })).status).toBe(200);
    await settled(held.app, id);
  };
  try {
    await add(lines.slice(0, 2));
    await stop();
    rmSync(gate + ".argv");
    expect((await held.app.call("POST", `bots/${id}/tasks/${threadId}/resume`, {})).status).toBe(202);
    await vi.waitFor(() => expect(existsSync(gate + ".argv")).toBe(true), { timeout: 30_000 });
    await add(lines.slice(2));
    await stop();
    await end.closed();
  } finally {
    writeFileSync(gate, "");
  }
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  config.instances.claude.environment = { FAKE_CLAUDE_PROMPT_LOG: turnLog, FAKE_CLAUDE_MODE: "resume-fails" };
  writeFileSync(configFile, JSON.stringify(config));
  const app = await boot();
  const told = async (path: string, body: object) => {
    const [before, answers] = [prompts().length, await app.answers(id)];
    expect((await app.call("POST", `bots/${id}/${path}`, body)).status).toBe(202);
    await vi.waitFor(async () => expect(await app.answers(id)).toBeGreaterThan(answers), { timeout: 30_000 });
    await settled(app, id);
    return prompts().slice(before);
  };
  const all = lines.flatMap(marks);
  const [refused, accepted, ...rest] = await told(`tasks/${threadId}/resume`, {});
  expect(rest).toEqual([]);
  expect(marks(refused!)).toEqual(all);
  expect(accepted).toContain("The provider session could not be resumed");
  expect(marks(accepted!)).toEqual(all);
  expect((await app.call("PATCH", `bots/${id}`, { cwd: home })).status).toBe(200);
  expect((await told("messages", { threadId, text: "What is on the list?" })).map(marks)).toEqual([all]);
  expect(await app.asked(id)).toEqual(["List the colors", start, ...lines, "What is on the list?"]);
}, 120_000);

it.each(["refused", "fresh", "resumed", "unseeded"])("keeps a read line once across a restart with the session %s", async session => {
  const prior = session === "refused" || session === "resumed" ? "List the colors" : undefined;
  const { id, threadId, send, gate, start } = await heldChat("bots", prior);
  const sendId = "send-read-line-0001";
  try {
    expect((await send(lines[0], { sendId })).body.steered).toBe(true);
    writeFileSync(gate + ".read-next", "");
    await vi.waitFor(() => expect(existsSync(gate + ".read-next")).toBe(false));
    await vi.waitFor(() => expect(readFileSync(join(DATA_DIR, "queued-sends.json"), "utf8")).not.toContain(sendId));
    await end.killed();
  } finally {
    writeFileSync(gate, "");
  }
  const before = prompts().length;
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  delete config.instances.claude.environment.FAKE_CLAUDE_HOLD_DIR;
  if (session === "refused") config.instances.claude.environment.FAKE_CLAUDE_MODE = "resume-fails";
  writeFileSync(configFile, JSON.stringify(config));
  const next = await boot();
  if (session === "fresh") expect((await next.call("PATCH", `bots/${id}`, { cwd: home })).status).toBe(200);
  expect((await next.call("POST", `bots/${id}/messages`, { threadId, text: "Continue the list" })).status).toBe(202);
  await vi.waitFor(async () => expect(await next.answers(id)).toBe(prior ? 2 : 1), { timeout: 30_000 });
  await settled(next, id);
  const turns = prompts().slice(before);
  const launches = readFileSync(turnLog, "utf8").trim().split("\n").slice(before);
  expect(launches.map(line => JSON.parse(line).argv.includes("--resume"))).toEqual(session === "refused" ? [true, false] : [session === "resumed"]);
  if (session === "refused") expect(turns[1]).toContain("The provider session could not be resumed");
  if (session === "fresh") expect(turns[0]).toContain("joining this conversation mid-thread");
  expect(turns.map(marks)).toEqual(session === "refused" ? [[], ["MARK101"]] : session === "resumed" ? [[]] : [["MARK101"]]);
  expect(await next.asked(id)).toEqual([...(prior ? [prior] : []), start, lines[0], "Continue the list"]);
}, 120_000);

it("keeps a read group line on Continue when a crash left no answer", async () => {
  const { id, botId, threadId, send, gate } = await heldChat("groups");
  try {
    expect((await send(lines[0], { sendId: "send-room-read-0001" })).body.message.steered).toBe(true);
    writeFileSync(gate + ".read-next", "");
    await vi.waitFor(() => expect(existsSync(gate + ".read-next")).toBe(false));
    await end.killed();
  } finally {
    writeFileSync(gate, "");
  }
  const before = prompts().length;
  const next = await boot();
  expect((await next.call("POST", `bots/${botId}/tasks/${threadId}/resume`, {})).status).toBe(202);
  await vi.waitFor(async () => expect(await next.answers(id)).toBeGreaterThan(0), { timeout: 30_000 });
  await settled(next, id);
  expect(prompts().slice(before).map(marks)).toEqual([["MARK101"]]);
}, 120_000);

it("keeps a phone reply, a picture and a card answer together after a crash", async () => {
  const { app, id, send, gate, start } = await heldChat("card");
  const rows = (await app.find(id)).messages as Message[];
  const replyToId = rows.find(row => row.text === start)!.id;
  const cardId = rows.find(row => row.kind === "options")!.id;
  const phone = { sendId: "phone-send-0000101", replyToId, actedAt: rows.at(-1)!.at, sendSeq: 2, sentAfterId: replyToId };
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+X2NDWQAAAABJRU5ErkJggg==", "base64");
  const picture = `Check MARK106\n\n<attached-image path="${saveImage(png, "image/png").path}" />`;
  try {
    for (const [text, extra] of [
      ["Reply MARK105", phone], [picture, { sendId: "picture-send-0000102" }], ["MARK107", { cardId, answered: "MARK107", sendId: "card-send-0000103" }],
    ] as const) expect((await send(text, extra)).body.steered).toBe(true);
    await vi.waitFor(() => expect(prompts().flatMap(marks)).toContain("MARK107"));
    await end.killed();
  } finally {
    writeFileSync(gate, "");
  }
  const before = prompts().length;
  const next = await boot();
  await vi.waitFor(async () => expect(await next.answers(id)).toBeGreaterThan(0), { timeout: 30_000 });
  await settled(next, id);
  expect(prompts().slice(before)).toHaveLength(1);
  const contents = JSON.parse(readFileSync(join(home, id + ".dump"), "utf8")).prompt.message.content;
  const text = contents.map((part: { text?: string }) => part.text).join("");
  expect(marks(text)).toEqual(["MARK105", "MARK106", "MARK107"]);
  expect(text).toContain(`--- quoted excerpt ---\n${start}`);
  expect(contents.filter((part: { type: string }) => part.type === "image")).toMatchObject([{ source: { data: png.toString("base64") } }]);
  expect((await next.call("POST", `bots/${id}/messages`, { text: "Reply MARK105", ...phone })).body.message.id).toBe((await next.find(id)).messages.find((row: Message) => row.sendId === phone.sendId).id);
  const saved: Message[] = (await next.find(id)).messages;
  expect(saved.filter(row => row.role === "user")).toMatchObject([{ text: start }, phone, { text: picture }, { text: "MARK107", answersCard: cardId }]);
  expect(saved.find(row => row.id === cardId)?.card?.answered).toBe("MARK107");
}, 120_000);

it.each([false, true])("continues the interrupted group turn once (member read the line: %s)", async read => {
  const { id, botId, threadId, send, gate, start } = await heldChat("groups");
  try {
    expect((await send("Add MARK104", { sendId: "send-room-0000104" })).body.message.steered).toBe(true);
    await vi.waitFor(() => expect(prompts().flatMap(marks)).toEqual(["MARK104"]));
    if (read) {
      writeFileSync(gate + ".read-next", "");
      await vi.waitFor(() => expect(existsSync(gate + ".read-next")).toBe(false));
    }
    await end.closed();
  } finally {
    writeFileSync(gate, "");
  }
  const before = prompts().length;
  const next = await boot();
  expect((await next.call("POST", `bots/${botId}/tasks/${threadId}/resume`, {})).status).toBe(202);
  await vi.waitFor(async () => expect(await next.answers(id)).toBe(read ? 2 : 1), { timeout: 30_000 });
  await settled(next, id);
  const resumed = prompts().slice(before);
  if (read) expect(resumed[0]).toContain("got no visible answer.");
  expect(resumed.map(marks)).toEqual(read ? [["MARK104"], ["MARK104"]] : [["MARK104"]]);
  // its own answer under the line keeps the bot from answering it twice
  if (read) expect(resumed[1]).toMatch(/Add MARK104\n(?:Blue: \[[^\n]*\n)?Blue: hello from fake claude/);
  expect(await next.asked(id)).toEqual([start, "Add MARK104"]);
}, 120_000);

it.each([["id", "read:0"], ["text", "read:0"], ["none", "work"]] as const)("recovers only the lines without a read from ChatGPT (%s)", async (reads, first) => {
  const { id, threadId } = seed(store => store.createBot({ name: "Blue" }, { seedMessages: false }), {
    FAKE_CODEX_MODE: "steer", FAKE_CODEX_READS: reads, FAKE_CODEX_STEERS: JSON.stringify([[first, "accept"], ["accept"]]),
    FAKE_CODEX_COMMENTARY: JSON.stringify([{ text: "Working", phase: "commentary" }]),
  });
  for (const name of ["codex", "slower"]) writeFileSync(listed(name), "");
  const app = await boot();
  const send = (text: string, n: number) => app.call("POST", `bots/${id}/messages`, { text, threadId, sendId: `send-chatgpt-line-${n}` });
  expect((await send("Make a list", 0)).status).toBe(202);
  await vi.waitFor(async () => expect(await app.answers(id)).toBe(1), { timeout: 30_000 });
  for (const [n, text] of lines.slice(0, 2).entries()) expect((await send(text, n + 1)).body.steered).toBe(true);
  await end.killed();
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  delete config.instances.codex.environment.FAKE_CODEX_MODE;
  writeFileSync(configFile, JSON.stringify(config));
  const next = await boot();
  await vi.waitFor(() => expect(prompts().length).toBeGreaterThan(1), { timeout: 30_000 });
  await settled(next, id);
  expect(prompts().slice(1).map(marks)).toEqual([reads === "none" ? ["MARK101", "MARK102"] : ["MARK102"]]);
  expect(await next.asked(id)).toEqual(["Make a list", ...lines.slice(0, 2)]);
}, 120_000);

const queuedEngines = [
  ["gemini", "antigravityAgent", "fake-agy-cli.ts", "gemini-3-pro"],
  ["muse", "museAgent", "fake-msp-cli.ts", "muse-spark-1.3"],
  ["grok", "grokAgent", "fake-acp-cli.ts", "grok-4.6"],
] as const;

it.each(queuedEngines)("keeps an unread send on %s through a hard close", async (instanceId, driver, file, model) => {
  const modelSelection = { instanceId, model };
  const { id, threadId } = seed(store => store.createBot({ name: "Blue", modelSelection }, { seedMessages: false }));
  const gate = join(home, id);
  const config = { cli: join(root, "server", "testing", file), fullAuto: true };
  const setup = (hold: boolean) => {
    const environment = {
      FAKE_TURN_LOG: turnLog,
      ...(instanceId === "muse" && { META_API_KEY: "fixture-meta-key", FAKE_MSP_MODE: hold ? "hang" : "happy" }),
      ...(instanceId === "grok" && { FAKE_ACP_MODE: hold ? "steer-hold" : "happy" }),
      ...(instanceId === "gemini" && hold && { FAKE_AGY_HOLD_FILE: gate }),
    };
    writeFileSync(configFile, JSON.stringify({ instances: { [instanceId]: { driver, environment, config } } }));
  };
  setup(true);
  const app = await boot();
  const send = (text: string, n: number) => app.call("POST", `bots/${id}/messages`, { text, threadId, sendId: `send-engine-line-000${n}` });
  const logged = () => existsSync(turnLog) ? readFileSync(turnLog, "utf8").trim().split("\n") : [];
  try {
    expect((await send("Make a list", 0)).status).toBe(202);
    await vi.waitFor(() => expect(logged()).toHaveLength(1), { timeout: 30_000 });
    const second = send("Add MARK110", 1).catch(() => undefined);
    if (instanceId === "grok") await vi.waitFor(() => expect(logged().flatMap(marks)).toEqual(["MARK110"]), { timeout: 30_000 });
    else expect((await second)?.body.queued).toBe(true);
    await end.killed();
    await second;
  } finally {
    writeFileSync(gate, "");
  }
  const before = logged().length;
  setup(false);
  const next = await boot();
  await vi.waitFor(async () => expect(await next.answers(id)).toBeGreaterThan(0), { timeout: 30_000 });
  await settled(next, id);
  expect(logged().slice(before).map(marks)).toEqual([["MARK110"]]);
  expect(await next.asked(id)).toEqual(["Make a list", "Add MARK110"]);
}, 120_000);

// a fresh session quotes the lines in its task record too
const latest = (text: string) => marks(text.split("[Now reply to the user's latest message:]").at(-1)!);

it("gives ChatGPT the unread and the declined line before the one put behind the reply", async () => {
  const { id, threadId } = seed(store => store.createBot({ name: "Blue" }, { seedMessages: false }), {
    FAKE_CODEX_MODE: "steer", FAKE_CODEX_STEERS: JSON.stringify([["accept"], ["reject"]]),
    FAKE_CODEX_COMMENTARY: JSON.stringify([{ text: "Working", phase: "commentary" }]),
  });
  for (const name of ["codex", "slower"]) writeFileSync(listed(name), "");
  const app = await boot();
  const send = (text: string, n: number, extra = {}) => app.call("POST", `bots/${id}/messages`, { text, threadId, sendId: `send-declined-line-${n}`, sendSeq: n + 1, ...extra });
  expect((await send("Make a list", 0)).status).toBe(202);
  await vi.waitFor(async () => expect(await app.answers(id)).toBe(1), { timeout: 30_000 });
  expect((await send("Export MARK203", 1, { deliver: "after" })).body.queued).toBe(true);
  expect((await send("Add MARK201", 2)).body.steered).toBe(true);
  expect((await send("Add MARK202", 3)).body.queued).toBe(true);
  await end.killed();
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  delete config.instances.codex.environment.FAKE_CODEX_MODE;
  writeFileSync(configFile, JSON.stringify(config));
  const before = prompts().length;
  const next = await boot();
  const resumed = () => prompts().slice(before).flatMap(latest);
  await vi.waitFor(() => expect(resumed().toSorted()).toEqual(["MARK201", "MARK202", "MARK203"]), { timeout: 30_000 });
  await settled(next, id);
  expect(resumed()).toEqual(["MARK201", "MARK202", "MARK203"]);
  expect(await next.asked(id)).toEqual(["Make a list", "Add MARK201", "Add MARK202", "Export MARK203"]);
}, 120_000);

it("gives Claude the unread line before a later question the helper handed back", async () => {
  const modelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
  const { id, threadId } = seed(store => store.createBot({ name: "Blue", modelSelection, autoApprove: true }, { seedMessages: false }));
  const gate = join(home, id);
  const reply = join(home, id + ".helper.json");
  writeFileSync(reply, JSON.stringify([
    { type: "assistant", message: { content: [{ type: "text", text: "HANDOFF" }] } },
    { type: "result", is_error: false, result: "HANDOFF", usage: { input_tokens: 1, output_tokens: 1 } },
  ]));
  const environment = { FAKE_CLAUDE_HOLD_DIR: home, FAKE_CLAUDE_HOLD_TOOL: "1", FAKE_CLAUDE_PROMPT_LOG: turnLog, FAKE_CLAUDE_FORK_FIXTURE: reply };
  const config = { cli: join(root, "server", "testing", "fake-claude-cli.ts"), permissionMode: "bypassPermissions" };
  writeFileSync(configFile, JSON.stringify({ instances: { claude: { driver: "claudeAgent", environment, config } } }));
  const app = await boot();
  const send = (text: string, n: number) => app.call("POST", `bots/${id}/messages`, { text, threadId, sendId: `send-handed-back-${n}` });
  const [start, unread, question] = ["Check the prices hold:" + id, "Add MARK201", "What is the price for MARK202?"];
  try {
    expect((await send(start, 0)).status).toBe(202);
    await vi.waitFor(() => expect(existsSync(gate + ".argv")).toBe(true), { timeout: 30_000 });
    expect((await send(unread, 1)).body.steered).toBe(true);
    await vi.waitFor(() => expect(prompts().flatMap(marks)).toEqual(["MARK201"]));
    // an engine started in Auto takes no new line in Ask
    expect((await app.call("PATCH", `bots/${id}`, { autoApprove: false })).status).toBe(200);
    expect((await send(question, 2)).body.quick).toBe(true);
    await vi.waitFor(async () => expect((await app.call("GET", "bots?messages=200")).body.queued[threadId]?.map((item: { text: string }) => item.text)).toEqual([question]), { timeout: 30_000 });
    await end.killed();
  } finally {
    writeFileSync(gate, "");
  }
  const before = prompts().length;
  const next = await boot();
  const resumed = () => prompts().slice(before).flatMap(latest);
  await vi.waitFor(() => expect(resumed().toSorted()).toEqual(["MARK201", "MARK202"]), { timeout: 30_000 });
  await settled(next, id);
  expect(resumed()).toEqual(["MARK201", "MARK202"]);
  expect(await next.asked(id)).toEqual([start, unread, question]);
}, 120_000);
