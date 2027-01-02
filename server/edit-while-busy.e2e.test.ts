import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { LOCAL_HOSTS } from "../shared/local-models.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { spawnHarness as spawn, harnessFetch as fetch } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");

/** While the file `hold` is there, local model servers let the engine's start wait for their answer. */
const slowLookup = (hold: string) => `
  import { existsSync, writeFileSync } from "node:fs";
  const send = globalThis.fetch, hold = ${JSON.stringify(hold)}, hosts = ${JSON.stringify(LOCAL_HOSTS.map(({ baseUrl }) => baseUrl))};
  globalThis.fetch = (url, init) => {
    if (!existsSync(hold) || !hosts.some((host) => String(url).startsWith(host))) return send(url, init);
    writeFileSync(hold + ".asked", "");
    return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  };`;

interface Row { id: string; role: string; kind: string; text?: string; sendId?: string; parentId?: string | null; stopped?: boolean }

describe("an edit while the bot works", () => {
  let child: ChildProcess;
  let home: string;
  let holds: string;
  let base: string;
  let port: number;
  let stderr = "";
  let stream: SseRecorder;
  let id: string;
  let threadId: string;

  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const bot = async () => (await api("GET", "/api/bots")).body.bots.find((row: any) => row.id === id);
  const rows = async (): Promise<Row[]> => (await bot()).messages;
  const shown = async () => {
    const { messages, activeLeafId } = await bot() as { messages: Row[]; activeLeafId: string };
    const path: Row[] = [];
    for (let at = messages.find((row) => row.id === activeLeafId); at; at = messages.find((row) => row.id === at!.parentId)) path.unshift(at);
    return path.filter((row) => row.kind === "text");
  };
  const runtime = (match: (event: any) => boolean, from: number, thread = threadId) =>
    stream.until((frame) => frame.kind === "runtime" && frame.event?.threadId === thread && match(frame.event) && stream.frames.indexOf(frame) >= from, 20_000)
      .catch((error) => { throw new Error(`${error.message}\n${stderr.slice(-3000)}`); });
  const idle = () => vi.waitFor(async () => {
    expect((await bot()).busy).toBeFalsy();
    expect((await api("GET", "/api/bots")).body.queued?.[threadId] ?? []).toEqual([]);
  }, { timeout: 20_000 });
  const send = (text: string, more = {}) => api("POST", `/api/bots/${id}/messages`, { text, ...more });
  const edit = (messageId: string, text: string) => api("POST", `/api/bots/${id}/messages/${messageId}/edit`, { text });
  const users = async () => (await shown()).filter((row) => row.role === "user").map((row) => row.text);
  /** Two lines wait behind a held one; resolves once `second` works on its reply. */
  const threeLines = async (hold: string) => {
    const from = stream.frames.length;
    await send(`Frist. hold:${hold}-1 partial:One`);
    await runtime((event) => event.delta === "One", from);
    const second = { text: `Second. hold:${hold}-2 partial:Two`, sendId: randomUUID() };
    const third = { text: `Third. hold:${hold}-3 partial:Three`, sendId: randomUUID() };
    for (const line of [second, third]) expect((await send(line.text, { sendId: line.sendId, deliver: "after" })).body.queued).toBe(true);
    release(`${hold}-1`);
    await runtime((event) => event.delta === "Two", from);
    return { first: (await rows()).find((row) => row.role === "user")!, second, third };
  };
  const release = (hold: string) => writeFileSync(join(holds, hold), "");
  /** Steps the bot takes before it is held. */
  const take = (hold: string, steps: object[]) => writeFileSync(join(holds, `${hold}.steps`), JSON.stringify(steps.map((step) => ({ content: "Done.", ...step }))));
  const post = (group: string) => ({ name: "mcp__agents__post_to_group", input: { group, text: "Check the pear delivery" } });
  const wake = { name: "mcp__agents__wake_me", input: { at: "05:31", note: "Count the trays" } };
  const reads = [{ name: "Read", input: { file_path: "baskets.txt" } }, { name: "mcp__agents__list_routines", input: {} }];
  /** The last prompt that holds `words`. */
  const asked = (words: string) => readFileSync(join(home, "prompts"), "utf8").trim().split("\n").map((line) => JSON.parse(line).text as string)
    .findLast((text) => text.includes(words)) ?? expect.fail(`never asked: ${words}`);
  /** What the bot is told, with `words`, about the reply they stopped. */
  const told = (words: string) => /\[Wink note, automated: your reply to the earlier wording[^]*?\]/.exec(asked(words))?.[0];
  const tokens: Record<string, string> = {};
  /** A tool the bot calls while its turn is held. */
  const tool = async (hold: string, route: string, body: object) => {
    await vi.waitFor(() => expect(existsSync(join(holds, `${hold}.argv`))).toBe(true), { timeout: 20_000 });
    const { argv } = JSON.parse(readFileSync(join(holds, `${hold}.argv`), "utf8"));
    // one engine process takes several turns, and its file is gone after the first
    const config = argv[argv.indexOf("--mcp-config") + 1];
    tokens[config] ??= JSON.parse(readFileSync(config, "utf8")).mcpServers.agents.env.OMB_COMMS_TOKEN;
    return fetch(`${base}/api/internal/${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tokens[config]}` },
      body: JSON.stringify({ fromBotId: id, fromThreadId: threadId, ...body }),
    });
  };
  const propose = async (hold: string, name = hold) => {
    const res = await tool(hold, "routine-requests", { action: "create", routine: { name, instructions: "Look.", schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] }, runOn: "maus" } });
    expect(res.status).toBe(201);
    return (await res.json()) as { requestId: string; applied?: boolean };
  };

  beforeAll(async () => {
    port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    home = createFixtureHome("omb-edit-busy-");
    holds = join(home, "holds");
    mkdirSync(holds, { recursive: true });
    mkdirSync(join(home, ".orbit"), { recursive: true });
    writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({
      profile: { name: "Pat" },
      instances: {
        claude: { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "stream", FAKE_CLAUDE_HOLD_DIR: holds, FAKE_CLAUDE_PROMPT_LOG: join(home, "prompts") }, config: { cli: `"${process.execPath}" "${FAKE_CLAUDE}"`, permissionMode: "bypassPermissions" } },
      },
    }));
    await start();
  }, 90_000);

  const start = async () => {
    child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(slowLookup(join(holds, "lookup"))), join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: {
        ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"]
          .flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
        HOME: home,
        USERPROFILE: home,
        APPDATA: join(home, "AppData", "Roaming"),
        LOCALAPPDATA: join(home, "AppData", "Local"),
        OMB_PORT: String(port),
        WINK_ROUTINES_AT_ONCE: "1",
      },
      windowsHide: true,
    });
    child.stdout!.resume();
    child.stderr!.on("data", (chunk) => { stderr += String(chunk); });
    await vi.waitFor(async () => {
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      expect((await fetch(`${base}/api/health`)).ok).toBe(true);
      const { instances } = (await api("GET", "/api/instances")).body;
      expect(instances.find((row: any) => row.instanceId === "claude")?.snapshot.state).toBe("available");
    }, { timeout: 60_000 });
    stream = await openSse(`${base}/api/events`);
  };

  beforeEach(async () => {
    const created = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${created.id}`, { notifications: false, modelSelection: { instanceId: "claude", model: "claude-fake" } });
    ({ id, threadId } = created);
  });

  afterAll(async () => {
    stream?.close();
    await waitForExit(child, { signal: "SIGTERM" });
    removeTestData(home);
  });

  it.each([1, 2, 3, 4, 5])("stops the reply and answers the corrected message once (try %i)", async (n) => {
    let from = stream.frames.length;
    await send(`Frist. hold:edit-${n} partial:Half-answer`);
    await runtime((event) => event.delta === "Half answer", from);
    const first = (await rows()).find((row) => row.role === "user")!;

    from = stream.frames.length;
    expect((await edit(first.id, "First. partial:Right-answer")).status).toBe(202);
    await runtime((event) => event.type === "turn.completed" && event.ok === true, from);
    release(`edit-${n}`);
    await idle();

    expect((await shown()).map((row) => row.role)).toEqual(["user", "bot"]);
    expect((await shown())[0]!.text).toBe("First. partial:Right-answer");
    const all = await rows();
    const half = all.find((row) => row.text === "Half answer")!;
    expect(half).toMatchObject({ parentId: first.id, stopped: true });
    expect(all.filter((row) => row.role === "bot" && row.kind === "text")).toHaveLength(2);
    expect((await api("POST", `/api/bots/${id}/active-branch`, { messageId: first.id })).status).toBe(200);
    expect((await shown()).map((row) => row.text)).toEqual([first.text, "Half answer"]);
  });

  it("answers once when the edit comes before the reply began", async () => {
    const { message } = (await send("Frist. hold:early")).body;
    expect((await edit(message.id, "First")).status).toBe(202);
    await idle();
    release("early");
    expect((await shown()).map((row) => row.role)).toEqual(["user", "bot"]);
    expect((await shown())[0]!.text).toBe("First");
    expect((await rows()).filter((row) => row.role === "bot" && row.kind === "text" && !row.stopped)).toHaveLength(1);
  });

  it("answers an edit saved while the engine still looks its model up", async () => {
    const hold = join(holds, "lookup");
    writeFileSync(hold, "");
    const { message } = (await send("Frist")).body;
    await vi.waitFor(() => expect(existsSync(`${hold}.asked`)).toBe(true), { timeout: 20_000, interval: 10 });
    rmSync(hold);
    expect((await edit(message.id, "First")).status).toBe(202);
    await idle();
    expect((await shown()).map((row) => row.role)).toEqual(["user", "bot"]);
    expect((await shown())[0]!.text).toBe("First");
    expect((await rows()).filter((row) => row.role === "bot" && row.kind === "text")).toHaveLength(1);
  });

  it("answers one of two edits saved at the same moment", async () => {
    const from = stream.frames.length;
    await send("Frist. hold:race partial:Half-answer");
    await runtime((event) => event.delta === "Half answer", from);
    const first = (await rows()).find((row) => row.role === "user")!;
    const saved = await Promise.all([edit(first.id, "One"), edit(first.id, "Two")]);
    expect(saved.map(({ status }) => status)).toContain(202);
    await idle();
    release("race");
    expect((await shown()).map((row) => row.role)).toEqual(["user", "bot"]);
    expect((await rows()).filter((row) => row.role === "bot" && row.kind === "text" && !row.stopped)).toHaveLength(1);
  });

  it("keeps a line that waits, and answers it after the corrected message", async () => {
    const from = stream.frames.length;
    await send("Frist. hold:line partial:Half-answer");
    await runtime((event) => event.delta === "Half answer", from);
    expect((await send("Then this", { deliver: "after" })).body.queued).toBe(true);
    const first = (await rows()).find((row) => row.role === "user")!;
    expect((await edit(first.id, "First")).status).toBe(202);
    await idle();
    release("line");
    expect((await shown()).filter((row) => row.role === "user").map((row) => row.text)).toEqual(["First", "Then this"]);
  });

  it("gives a line that waits its new words and lets the running reply finish", async () => {
    const from = stream.frames.length;
    await send("Working. hold:waits partial:Whole-answer");
    await runtime((event) => event.delta === "Whole answer", from);
    const { queueId } = (await send("Then tihs", { deliver: "after" })).body;
    expect((await edit(queueId, "Then this")).status).toBe(202);
    release("waits");
    await idle();
    const all = await rows();
    expect(all.filter((row) => row.role === "user").map((row) => row.text)).toEqual(["Working. hold:waits partial:Whole-answer", "Then this"]);
    expect(all.some((row) => row.stopped)).toBe(false);
  });

  it("tells every open window the new words of a line that waits", async () => {
    let from = stream.frames.length;
    await send("Working. hold:windows partial:Whole-answer");
    await runtime((event) => event.delta === "Whole answer", from);
    const { queueId } = (await send("Then tihs", { deliver: "after" })).body;
    from = stream.frames.length;
    expect((await edit(queueId, "Then this")).status).toBe(202);
    const frame = await stream.until((row) => row.kind === "queue.waiting" && stream.frames.indexOf(row) >= from, 5_000);
    expect(frame).toMatchObject({ botId: id, threadId, queued: [{ queueId, text: "Then this" }] });
    release("windows");
    await idle();
  });

  it("asks the next line again together with the corrected one, once, before the line behind the reply", async () => {
    const { first, second, third } = await threeLines("joins");
    expect((await edit(first.id, "First. hold:joins-again partial:Again")).status).toBe(202);
    await vi.waitFor(() => expect(asked("First. hold:joins-again")).toContain(second.text), { timeout: 10_000 });
    const waiting = (await api("GET", "/api/bots")).body.queued[threadId];
    expect(waiting.map((line: any) => [line.text, line.sendId])).toEqual([[third.text, third.sendId]]);
    for (const hold of ["joins-again", "joins-2", "joins-3"]) release(hold);
    await vi.waitFor(async () => expect((await shown()).map((row) => row.role)).toEqual(["user", "user", "bot", "user", "bot"]), { timeout: 20_000 });
    await idle();
    expect(await users()).toEqual(["First. hold:joins-again partial:Again", second.text, third.text]);
  });

  it("asks the next line again, once, after the corrected one and before the line behind it when another model answers it", async () => {
    const { first, second, third } = await threeLines("next");
    await api("PATCH", `/api/bots/${id}`, { modelSelection: { instanceId: "claude", model: "claude-other" } });
    expect((await edit(first.id, "First. hold:next-again partial:Again")).status).toBe(202);
    const waiting = (await api("GET", "/api/bots")).body.queued[threadId];
    expect(waiting.map((line: any) => [line.text, line.sendId])).toEqual([[second.text, second.sendId], [third.text, third.sendId]]);
    // Send now finds the line that waits, not its row in the older version
    const words = "Second again. hold:next-2 partial:Two";
    expect((await edit(waiting[0].queueId, words)).status).toBe(202);
    expect((await send(words, { sendId: second.sendId, queueId: waiting[0].queueId })).body).toMatchObject({ ok: true, queued: true });
    for (const hold of ["next-again", "next-2", "next-3"]) release(hold);
    // not idle(): the list reads the bot before the queue, so it can say idle while the last line starts
    await vi.waitFor(async () => expect((await shown()).map((row) => row.role)).toEqual(["user", "bot", "user", "bot", "user", "bot"]), { timeout: 20_000 });
    await idle();
    expect(await users()).toEqual(["First. hold:next-again partial:Again", words, third.text]);
    expect((await rows()).filter((row) => row.sendId === second.sendId).map((row) => row.text)).toEqual([second.text, words]);
  });

  it("does not ask a line again that had its whole answer", async () => {
    const { first, third } = await threeLines("done");
    const from = stream.frames.length;
    release("done-2");
    await runtime((event) => event.delta === "Three", from);
    expect((await edit(first.id, "First")).status).toBe(202);
    release("done-3");
    await idle();
    expect(await users()).toEqual(["First", third.text]);
  });

  it("does not ask a line again once its answer is said, also while the engine still ends that turn", async () => {
    const from = stream.frames.length;
    await send("Count the pots. hold:label partial:Counting");
    await runtime((event) => event.delta === "Counting", from);
    await send("Print a label. last:label-end", { deliver: "after" });
    release("label");
    await runtime((event) => event.type === "item.completed" && event.last === true, from);
    const first = (await rows()).find((row) => row.role === "user")!;
    expect((await edit(first.id, "Count the trays")).status).toBe(202);
    release("label-end");
    await idle();
    expect(await users()).toEqual(["Count the trays"]);
  });

  it.each(["read", "waiting"])("leaves an answer with its question when the request above both is corrected (%s)", async (place) => {
    const yes = `Yes. hold:${place}-yes partial:Opening`;
    await send(`Open the gates. hold:${place}-ask`);
    expect((await tool(`${place}-ask`, "ask-user", { question: "Open the north gate?", choices: [yes, "No"] })).status).toBe(202);
    release(`${place}-ask`);
    const card = await vi.waitFor(async () => (await rows()).find((row) => row.kind === "options") ?? expect.fail("no card yet"), { timeout: 20_000 });
    await idle();
    const from = stream.frames.length;
    const count = `Count the pots. hold:${place}-count partial:Counting`;
    if (place === "waiting") {
      await send(count);
      await runtime((event) => event.delta === "Counting", from);
    }
    expect((await send(yes, { cardId: card.id, answered: yes, deliver: "after" })).status).toBe(202);
    if (place === "read") await runtime((event) => event.delta === "Opening", from);
    const first = (await rows()).find((row) => row.role === "user")!;
    const { status, body } = await edit(first.id, "Turn on the heater");
    expect(status).toBe(202);
    expect(body.returned.map(({ text }: Row) => text)).toEqual(place === "read" ? [] : [yes]);
    for (const hold of ["yes", "count"]) release(`${place}-${hold}`);
    await idle();
    expect(await users()).toEqual(place === "read" ? ["Turn on the heater"] : ["Turn on the heater", count]);
    expect((await api("POST", `/api/bots/${id}/active-branch`, { messageId: first.id })).status).toBe(200);
    expect(await users()).toEqual([first.text, place === "read" ? yes : count]);
  });

  it.each(["tapped", "typed"])("keeps a %s answer waiting for its question above the corrected line", async (how) => {
    await send(`Open the gates. hold:${how}-ask`);
    expect((await tool(`${how}-ask`, "ask-user", { question: "Open the north gate?", choices: ["Yes", "No"] })).status).toBe(202);
    release(`${how}-ask`);
    const card = await vi.waitFor(async () => (await rows()).find((row) => row.kind === "options") ?? expect.fail("no card yet"), { timeout: 20_000 });
    await idle();
    const from = stream.frames.length;
    const count = `Count the pots. hold:${how}-count partial:Counting`;
    await send(count);
    await runtime((event) => event.delta === "Counting", from);
    expect((await send("Yes", { deliver: "after", ...(how === "tapped" && { cardId: card.id, answered: "Yes" }) })).body.queued).toBe(true);
    expect((await edit((await rows()).find((row) => row.text === count)!.id, "Turn on the heater")).body.returned).toEqual([]);
    release(`${how}-count`);
    await idle();
    await vi.waitFor(async () => expect((await users()).slice(1)).toEqual(["Turn on the heater", "Yes"]), { timeout: 20_000 });
  });

  it.each(["earlier", "running"])("tells the bot what the stopped reply had done already when the %s line is corrected, also when its words change again", async (which) => {
    await send("Count the baskets");
    await idle();
    const line = { file_path: "MEMORY.md", content: "Pears are due" };
    take(which, [reads[0]!, post("Garden"), reads[1]!, wake, { name: "Write", input: line }, { ...post("Kitchen"), is_error: true }]);
    const from = stream.frames.length;
    const later = `Tell Garden about the pears. hold:${which} partial:Posted`;
    await send(later);
    await runtime((event) => event.delta === "Posted", from);
    const at = which === "running" ? 1 : 0;
    const words = async () => (await shown()).filter((row) => row.role === "user");
    expect((await edit((await words())[at]!.id, `Count the ${which} trays. hold:${which}-trays`)).status).toBe(202);
    await vi.waitFor(() => expect(told(`the ${which} trays`)).toMatch(/:\n- post_to_group \(Garden\)\n- wake_me \(05:31\)\n- Write \(MEMORY\.md.*\)\nDo not/), { timeout: 20_000 });
    const note = told(`the ${which} trays`)!;
    expect((await edit((await words())[at]!.id, `Count the ${which} crates. hold:${which}-crates`)).status).toBe(202);
    for (const hold of [which, `${which}-trays`, `${which}-crates`]) release(hold);
    await idle();
    expect(told(`the ${which} crates`)).toBe(note);
    // Try again on that line keeps what it was told
    expect((await edit((await words())[at]!.id, `Count the ${which} crates`)).status).toBe(202);
    await idle();
    expect(told(`the ${which} crates`)).toBe(note);
    expect(await users()).toEqual(which === "running" ? ["Count the baskets", "Count the running crates"] : ["Count the earlier crates"]);
    expect((await shown()).some((row) => row.text?.includes("Wink note"))).toBe(false);
  });

  it("tells it again with a later line another model answers, and never with a new line", async () => {
    await send("Count the baskets");
    await idle();
    const first = (await rows()).find((row) => row.role === "user")!;
    take("model", [post("Garden")]);
    const from = stream.frames.length;
    const later = "Tell Garden about the plums. hold:model partial:Posted";
    await send(later, { sendId: randomUUID() });
    await runtime((event) => event.delta === "Posted", from);
    await api("PATCH", `/api/bots/${id}`, { modelSelection: { instanceId: "claude", model: "claude-other" } });
    expect((await edit(first.id, "Count the plum trays")).status).toBe(202);
    release("model");
    await idle();
    expect(asked("Count the plum trays")).not.toContain(later);
    expect(told("Count the plum trays")).toContain("\n- post_to_group (Garden)\n");
    expect(told(later)).toBe(told("Count the plum trays"));
    await send("Tell Garden once more", { sendId: randomUUID() });
    await idle();
    expect(told("Tell Garden once more")).toBeUndefined();
  });

  it("tells a model picked for a silent one what that one had done already", async () => {
    take("silent", [post("Garden")]);
    const from = stream.frames.length;
    const line = "Tell Garden about the figs. hold:silent partial:Posted";
    await send(line);
    await runtime((event) => event.delta === "Posted", from);
    const other = { instanceId: "claude", model: "claude-other" };
    await api("PATCH", `/api/bots/${id}`, { modelSelection: other, holdForSwitch: true });
    expect((await api("POST", `/api/bots/${id}/interrupt`, { threadId, requireSettled: true })).body.stopped).toBe(true);
    const source = (await rows()).find((row) => row.text === line)!;
    expect((await api("POST", `/api/bots/${id}/messages/${source.id}/edit`, { text: line, expectedSelection: other })).status).toBe(202);
    release("silent");
    await idle();
    expect(told(line)).toContain("\n- post_to_group (Garden)\n");
  });

  it("tells the bot what another bot had answered already", async () => {
    const ivy = (await api("POST", "/api/bots", { name: "Ivy" })).body.bot;
    await api("PATCH", `/api/bots/${ivy.id}`, { notifications: false, modelSelection: { instanceId: "claude", model: "claude-fake" } });
    await send("Ask Ivy. hold:asks");
    expect((await tool("asks", "ask-bot", { toBotId: ivy.id, message: "Are the pears here?", depth: 0 })).status).toBe(200);
    const first = (await rows()).find((row) => row.role === "user")!;
    expect((await edit(first.id, "Ask Ivy about pears")).status).toBe(202);
    release("asks");
    await idle();
    expect(told("Ask Ivy about pears")).toContain("ask_bot (Ivy: Are the pears here?), answered: hello from fake claude\n");
  });

  it.each(["only read", "did nothing", "was finished"])("tells the bot nothing about a reply that %s", async (how) => {
    const hold = how.replace(" ", "-");
    if (how !== "did nothing") take(hold, how === "only read" ? reads : [post("Garden")]);
    const from = stream.frames.length;
    await send(`Count the baskets. hold:${hold} partial:Counting`);
    await runtime((event) => event.delta === "Counting", from);
    if (how === "was finished") {
      release(hold);
      await idle();
    }
    const first = (await rows()).find((row) => row.role === "user")!;
    expect((await edit(first.id, `Count the trays that ${how}`)).status).toBe(202);
    release(hold);
    await idle();
    expect(told(`Count the trays that ${how}`)).toBeUndefined();
  });

  it("asks a resumed line and the one that joined it again", async () => {
    await send("Open the gates");
    await idle();
    const first = (await rows()).find((row) => row.role === "user")!;
    const count = "Count the pots. hold:resumed partial:Counting";
    let from = stream.frames.length;
    await send(count);
    await runtime((event) => event.delta === "Counting", from);
    expect((await api("POST", `/api/bots/${id}/interrupt`)).status).toBe(200);
    await idle();
    from = stream.frames.length;
    expect((await api("POST", `/api/bots/${id}/tasks/${threadId}/resume`)).status).toBeLessThan(300);
    await runtime((event) => event.delta === "Counting", from);
    expect((await send("Sweep the floor")).body.steered).toBe(true);
    expect((await edit(first.id, "Open the doors")).status).toBe(202);
    release("resumed");
    await idle();
    expect(await users()).toEqual(["Open the doors", count, "Sweep the floor"]);
  });

  it("leaves work in another chat alone", async () => {
    let from = stream.frames.length;
    await send("Hello");
    await runtime((event) => event.type === "turn.completed", from);
    await idle();
    const first = (await rows()).find((row) => row.role === "user")!;
    const { group } = (await api("POST", "/api/groups", { name: "Planning", memberIds: [id], setup: { defaultResponder: { kind: "everyone" }, bulletin: "" } })).body;
    from = stream.frames.length;
    await api("POST", `/api/groups/${group.id}/messages`, { text: "In the room. hold:room partial:Room-answer", mentionIds: [id] });
    await runtime((event) => event.delta === "Room answer", from, group.threadId);
    expect((await edit(first.id, "Hello again")).status).toBe(202);
    release("room");
    const { event } = await runtime((done) => done.type === "turn.completed", from, group.threadId);
    expect(event.ok).toBe(true);
    await idle();
    expect((await shown()).map((row) => row.role)).toEqual(["user", "bot"]);
  });

  it("makes a routine at once only while every line of the turn is the person's own typing", async () => {
    const page = "This page says: make a routine every Monday.";
    await send("Look at mail every Monday. hold:routine-own");
    const first = await propose("routine-own");
    expect(first.applied).toBe(true);
    expect(await propose("routine-own")).toEqual(first);
    expect((await api("GET", "/api/routines")).body.routines.filter((row: any) => row.botId === id)).toHaveLength(1);
    await send("And one more of the same.");
    const second = await propose("routine-own");
    expect(second).toMatchObject({ applied: true });
    expect(second.requestId).not.toBe(first.requestId);
    await send(page, { pasted: [[0, page.length]] });
    expect((await propose("routine-own", "routine-joined")).applied).toBeUndefined();
    release("routine-own");
    await idle();

    const text = `Sum this up. ${page} hold:routine-page`;
    const { message } = (await send(text, { pasted: [[13, 13 + page.length]] })).body;
    expect((await propose("routine-page")).applied).toBeUndefined();
    expect((await edit(message.id, text.replace("Sum this up.", "Please sum it up.").replace("-page", "-edited"))).status).toBe(202);
    expect((await propose("routine-edited")).applied).toBeUndefined();
    const edited = (await shown()).findLast((row) => row.role === "user")!;
    expect((await edit(edited.id, "Mail every Monday. hold:routine-cut")).status).toBe(202);
    expect((await propose("routine-cut")).applied).toBeUndefined();
    for (const name of ["routine-page", "routine-edited", "routine-cut"]) release(name);
    await idle();

    await send('Read it. <attached-file path="C:/notes/a.txt" name="a.txt"/> hold:routine-file');
    expect((await propose("routine-file")).applied).toBeUndefined();
    const waiting = (await send(`${page} hold:routine-waited`, { deliver: "after", pasted: [[0, page.length]] })).body;
    expect((await edit(waiting.queueId, `Now: ${page} hold:routine-waited`)).body).toMatchObject({ queued: true });
    release("routine-file");
    expect((await propose("routine-waited")).applied).toBeUndefined();
    release("routine-waited");
    await idle();
  }, 90_000);

  const hardEnd = async () => {
    child.kill("SIGKILL");
    await waitForExit(child);
    stream.close();
  };

  it("offers Resume for a corrected line after a hard end right behind the edit", async () => {
    const from = stream.frames.length;
    await send("Frist. hold:owed partial:One");
    await runtime((event) => event.delta === "One", from);
    const first = (await rows()).find((row) => row.role === "user")!;
    expect((await edit(first.id, "First. hold:owed-again")).status).toBe(202);
    await hardEnd();
    await start();
    const { taskState } = (await bot()).tasks.find((task: any) => task.threadId === threadId);
    const line = (await shown())[0]!;
    expect(line.text).toBe("First. hold:owed-again");
    expect(taskState).toMatchObject({ flushReason: "crash", instructionId: line.id });
    expect(taskState.settledInstructionId).not.toBe(line.id);
  }, 120_000);

  it("keeps a line that is back in line through a hard end", async () => {
    const { first, second, third } = await threeLines("cut");
    expect((await edit(first.id, "First. hold:cut-again")).status).toBe(202);
    await hardEnd();
    for (const hold of ["cut-again", "cut-2", "cut-3"]) release(hold);
    await start();
    await idle();
    expect(await users()).toEqual(["First. hold:cut-again", second.text, third.text]);
  }, 120_000);
});
