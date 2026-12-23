import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { askedOwnerLine } from "../owner-search.ts";
import { TestCa } from "../phone-relay/testing/pki.ts";
import { harnessFetch, harnessToken, spawnHarness, stopHarness } from "../testing/harness-auth.ts";
import { freePortBlock } from "../testing/ports.ts";
import { createFixtureHome, removeTestData } from "../testing/test-home.ts";

const server = join(import.meta.dirname, "..");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
type File = { id: string; name: string; type: string; bytes: number };
type Line = { id: string; text: string; author: { name: string }; links?: Record<string, File> };
const until = <T>(check: () => T | Promise<T>, timeout = 15_000) => vi.waitFor(check, { timeout, interval: 100 });

/** Holds back the host's word on one posted answer for as long as the file `slow` is there, and takes no upload while `uploads` is. */
const slowAnswer = `
import { Server } from "node:https";
import { existsSync, writeFileSync } from "node:fs";
const slow = process.env.HOME + "/slow", emit = Server.prototype.emit;
Server.prototype.emit = function (event, req, res) {
  if (event === "request" && req.url.includes("/files?uploadId") && existsSync(process.env.HOME + "/uploads")) return writeFileSync(process.env.HOME + "/uploads.held", "") ?? true;
  if (event === "request" && req.url.endsWith("/bot-send") && existsSync(slow) && !existsSync(slow + ".held")) {
    const end = res.end;
    res.end = function (...args) {
      writeFileSync(slow + ".held", "");
      const wait = setInterval(() => { if (!existsSync(slow)) { clearInterval(wait); end.apply(this, args); } }, 20);
      return this;
    };
  }
  return emit.apply(this, arguments);
};`;

function pc(name: string, bot: string) {
  const home = createFixtureHome("omb-links-");
  const project = join(home, "project");
  let child: ChildProcess;
  let base = "";
  let port = 0;
  let stderr = "";
  const get = (path: string, init?: RequestInit) => harnessFetch(base + path, init);
  const api = async (method: string, path: string, body?: object) => {
    const response = await get("/api/" + path, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
    const text = await response.text();
    if (!response.ok) throw new Error(`${name} ${method} ${path}: ${response.status} ${text} ${stderr}`);
    return JSON.parse(text);
  };
  return {
    name, bot, home, project, api, get, id: "", terminal: undefined as unknown as { access: { url: string; token: string }; report(pane: string, text: string): Promise<void>; close(): Promise<void> },
    plain: (url: string, init?: RequestInit) => fetch(url, init),
    /** As the pane asks, following the redirect harnessFetch refuses. */
    signedIn: async (path: string) => fetch(base + path, { headers: { authorization: `Bearer ${await harnessToken(base)}` } }),
    async start(ca: TestCa, host: string, at: number, peer: number) {
      port = at;
      const { keyPem, certPem } = await ca.issue(host);
      writeFileSync(join(home, "relay.json"), JSON.stringify({ host, key: keyPem, cert: certPem, ca: ca.certPem, port: port + 2, peer: peer + 2 }));
      mkdirSync(join(home, ".orbit"), { recursive: true });
      mkdirSync(join(project, "img"), { recursive: true });
      this.replies("ready");
      const claude = { driver: "claudeAgent", environment: { FAKE_CLAUDE_HOLD_DIR: home, FAKE_CLAUDE_REPLY_FIXTURE: join(home, "reply.json"), FAKE_CLAUDE_PROMPT_LOG: join(home, "prompts.ndjson") }, config: { cli: `"${process.execPath}" "${join(server, "testing", "fake-claude-cli.ts")}"` } };
      writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: { claude, second: { ...claude, environment: { ...claude.environment, FAKE_CLAUDE_REPLY_FIXTURE: join(home, "second.json") } } }, profile: { name }, features: { memoryNotes: false } }));
      base = `http://127.0.0.1:${port}`;
      const terminals = "../testing/chat-terminal.mjs";
      this.terminal = await (await import(terminals)).chatTerminal(home, base);
      await this.boot();
      this.id = (await api("POST", "bots", { notifications: false })).bot.id;
      await api("PATCH", "bots/" + this.id, { name: bot, cwd: project, autoApprove: true, modelSelection: { instanceId: "claude", model: "claude-sonnet-5-6", mode: "pinned" } });
    },
    async boot() {
      child = spawnHarness(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(slowAnswer), "--import", new URL("../testing/team-room-hook.ts", import.meta.url).href, join(server, "index.ts")], {
        cwd: join(server, ".."),
        env: {
          ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec"].map((key) => [key, process.env[key]])),
          OMB_TERMINAL_URL: this.terminal.access.url, OMB_TERMINAL_TOKEN: this.terminal.access.token, OMB_USER_DATA: join(home, "user-data"),
          HOME: home, USERPROFILE: home, OMB_PORT: String(port), CODEX_HOME: join(home, ".codex"),
          APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
        },
      });
      child.stdout!.resume();
      child.stderr!.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
      await until(async () => expect((await get("/api/health").catch(() => null))?.ok, stderr).toBe(true), 40_000);
    },
    /** Rows an earlier run left at the end of a thread, written while this PC is off. */
    left(threadId: string, rows: { id: string; kind: string; text?: string; [field: string]: unknown }[]) {
      const db = new DatabaseSync(join(home, ".orbit", "messages.db"));
      for (const row of rows) {
        const leaf = db.prepare("SELECT active_leaf_id AS id FROM thread_state WHERE thread_id = ?").get(threadId)?.id;
        const at = Date.now();
        db.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, 'bot', ?, ?, ?)")
          .run(threadId, row.id, at, row.kind, row.text ?? null, JSON.stringify({ at, role: "bot", ...(leaf ? { parentId: leaf } : {}), ...row }));
        db.prepare("UPDATE thread_state SET active_leaf_id = ? WHERE thread_id = ?").run(row.id, threadId);
      }
      db.close();
    },
    /** What this PC's bot answers next. */
    replies(text: string, from = "reply.json") {
      writeFileSync(join(home, from), JSON.stringify([
        { type: "assistant", message: { content: [{ type: "text", text }] } },
        { type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } },
      ]));
    },
    /** Writes a file and links it. */
    link(file: string, body: string) {
      writeFileSync(join(project, file), body);
      return `[${file}](${join(project, file).replaceAll("\\", "/")})`;
    },
    /** A prompt with hold:<name> waits in its turn until it is let go. */
    held: (name: string) => until(() => expect(existsSync(join(home, name + ".argv"))).toBe(true), 30_000),
    /** The files the first prompt that holds `words` lists on this PC: what each holds, or what it says instead. */
    given(words: string) {
      const log = join(home, "prompts.ndjson");
      const prompt = existsSync(log) && readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => (JSON.parse(line).text as string).replaceAll("\u200B", "")).find((text) => text.includes(words));
      if (!prompt) return undefined;
      return Object.fromEntries((prompt.split("Files on these lines, saved on this PC:\n")[1] ?? "").split("\n").flatMap((line) => {
        const [, file, path = ""] = /^([^:]+): (.+)$/.exec(line) ?? [];
        return path.startsWith(home) ? [[file, readFileSync(path, "latin1")]] : path === "(could not download)" ? [[file, path]] : [];
      })) as Record<string, string>;
    },
    /** What the turn held as `name` gave its tools. */
    tools(name: string) {
      const { argv } = JSON.parse(readFileSync(join(home, name + ".argv"), "utf8")) as { argv: string[] };
      return JSON.parse(readFileSync(argv[argv.indexOf("--mcp-config") + 1]!, "utf8")).mcpServers as Record<string, { env: Record<string, string> }>;
    },
    /** Opens a helper from that turn; its pane id. */
    async helper(name: string): Promise<string> {
      const { env } = this.tools(name).terminal!;
      const response = await fetch(`${env.OMB_TERMINAL_URL}/v1/bots/${env.OMB_BOT_ID}/terminal/open`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${env.OMB_TERMINAL_TOKEN}` }, body: JSON.stringify({ label: name, command: "claude fixture-helper", caller: env.OMB_COMMS_TOKEN }),
      });
      const opened = await response.json() as { sessionId: string };
      expect(opened.sessionId, JSON.stringify(opened)).toBeTruthy();
      return opened.sessionId;
    },
    /** As the bot's own tool posts from that turn. */
    async posts(name: string, text: string) {
      const { agents } = this.tools(name);
      const response = await fetch(base + "/api/internal/post-to-group", {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${agents!.env.OMB_COMMS_TOKEN}` }, body: JSON.stringify({ group: "TK", text }),
      });
      return await response.text();
    },
    /** As the bot's own tool looks into its owner's 1:1 from that turn. */
    async looks(name: string, query: string) {
      const { agents } = this.tools(name);
      const response = await fetch(base + "/api/internal/my-chats", {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${agents!.env.OMB_COMMS_TOKEN}` }, body: JSON.stringify({ query }),
      });
      return response.text();
    },
    page(file: string, title: string) {
      writeFileSync(join(project, "style.css"), "body { background: url('img/logo.png'); color: rgb(1, 2, 3) }");
      writeFileSync(join(project, "app.js"), "document.title = 'from app.js'");
      writeFileSync(join(project, "img", "logo.png"), PNG);
      writeFileSync(join(project, file), `<!doctype html><link rel="stylesheet" href="style.css"><h1>${title}</h1><img src="img/logo.png"><script src="./app.js"></script>`);
      return join(project, file);
    },
    quit: () => stopHarness(child),
    /** Answers the host has not taken yet. */
    waiting() {
      const db = new DatabaseSync(join(home, ".orbit", "joined.db"), { readOnly: true });
      try {
        return db.prepare("SELECT count(*) AS n FROM bot_answers").get()!.n;
      } finally {
        db.close();
      }
    },
    /** The copies on their way to the group. */
    copies: () => [join(home, ".orbit", "link-copies"), tmpdir()].flatMap((dir) => (existsSync(dir) ? readdirSync(dir) : [])).filter((name) => /^(answer|wink-links)-/.test(name) && name !== "wink-links-mine"),
    /** What the finished copies hold. */
    copied() {
      const dir = join(home, ".orbit", "link-copies");
      return readdirSync(dir).flatMap((answer) => readdirSync(join(dir, answer)).map((file) => readFileSync(join(dir, answer, file), "utf8"))).sort();
    },
    async stop() {
      await this.terminal.close();
      await stopHarness(child);
      removeTestData(home);
    },
  };
}

const host = pc("Ada", "Alpha"), member = pc("Ben", "Beta"), third = pc("Cam", "Delta");
let group: { id: string; threadId: string; hosted: { roomId: string } };
let joined: string;
let person: string;
const mine = join(tmpdir(), "wink-links-mine");

beforeAll(async () => {
  const port = await freePortBlock([0, 1, 2, 3, 4, 5]);
  const ca = await TestCa.create();
  // what a power cut left, and a folder of somebody else's
  for (const dir of [join(member.home, ".orbit", "link-copies", "answer-cut"), mine]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "0"), "# Plan");
  }
  await Promise.all([host.start(ca, "abcdefghijklmnop.wink.test", port, port + 3), member.start(ca, "ponmlkjihgfedcba.wink.test", port + 3, port)]);
  group = (await host.api("POST", "groups", { name: "TK", memberIds: [host.id], hosted: true })).group;
  joined = "joined/rooms/" + group.hosted.roomId;
  const { code } = await host.api("POST", "rooms/" + group.hosted.roomId + "/invites");
  person = (await member.api("POST", "joined/join", { code })).room.me.id;
  await member.api("POST", joined + "/bots", { botId: member.id });
  await until(async () => expect((await member.api("GET", joined)).room.state?.teamBots?.[0]?.name).toBe("Beta"));
  await works(true);
}, 90_000);
afterAll(async () => {
  await Promise.all([host.stop(), member.stop()]);
  rmSync(mine, { recursive: true, force: true });
}, 30_000);

const works = async (on: boolean) => {
  await host.api("POST", `rooms/${group.hosted.roomId}/people/${person}/works`, { on });
  await member.api("POST", joined + "/people/host/works", { on });
};
const memberLine = async (text: string): Promise<Line | undefined> => (await member.api("GET", joined)).room.entries.find((line: Line) => line.text === text);
const hostLine = async (text: string) => (await host.api("GET", `threads/${group.threadId}/messages`)).messages.find((row: { text?: string; roomEntryId?: string }) => row.text === text && row.roomEntryId);
const linked = (links: Record<string, File> | undefined) => Object.values(links ?? {});
const asks = {
  host: (text: string) => host.api("POST", `groups/${group.id}/messages`, { text }),
  member: (text: string) => member.api("POST", joined + "/send", { text }),
};

/** The page's bytes as the pane loads them: signed in to the address that sends it to its grant. */
async function opened(on: typeof host, path: string) {
  const response = await on.signedIn("/api/" + path);
  const html = await response.text();
  expect(response.status, html).toBe(200);
  const policy = response.headers.get("content-security-policy")!;
  expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(policy).toMatch(/^sandbox allow-scripts;/);
  expect(policy).not.toContain("same-origin");
  expect(policy).toContain("connect-src 'none'");
  return { html, url: response.url };
}

const wholePage = (html: string, title: string) => {
  expect(html).toContain(`<h1>${title}</h1>`);
  expect(html).toContain(`src="data:image/png;base64,${PNG.toString("base64")}"`);
  expect(html).not.toMatch(/(href|src)="(style\.css|\.\/app\.js|img\/logo\.png)"/);
};

it.each(["host", "member"] as const)("a page the host's bot links opens on the member's PC when the %s asked", async (asker) => {
  const title = "Prices for the " + asker;
  const page = host.page(asker + ".html", title);
  const text = `Done: [the page](${page.replaceAll("\\", "/")})`;
  host.replies(text);
  await asks[asker]("@Alpha make the price page");
  await until(async () => expect(await memberLine(text)).toBeTruthy());
  await until(async () => expect(linked((await memberLine(text))?.links)).toMatchObject([{ name: asker + ".html" }]));
  // what it was when the bot answered
  writeFileSync(page, "<h1>later</h1>");
  const [file] = linked((await memberLine(text))!.links);
  const { html, url } = await opened(member, `${joined}/files/${file!.id}/page`);
  wholePage(html, title);
  // a page that reloads itself has no sign-in, only its grant
  expect((await member.plain(url)).status).toBe(200);
  expect((await member.plain(url.replace(/\/page\/.*/, "/page"))).status).toBe(401);
  expect((await member.plain(url.replace(file!.id, "A".repeat(24)))).status).toBe(401);
}, 60_000);

it.each(["host", "member"] as const)("a page the member's own bot links opens on the host's PC when the %s asked", async (asker) => {
  const title = "Plan for the " + asker;
  const text = `Here: [plan](${member.page(asker + "-plan.html", title).replaceAll("\\", "/")})`;
  member.replies(text);
  await asks[asker]("@Beta make the plan page");
  await until(async () => expect(await hostLine(text)).toBeTruthy());
  await until(async () => expect(linked((await hostLine(text))?.roomLinks)).toMatchObject([{ name: asker + "-plan.html" }]));
  const [file] = linked((await hostLine(text)).roomLinks);
  wholePage((await opened(host, `rooms/${group.hosted.roomId}/files/${file!.id}/page`)).html, title);
  await until(async () => expect(linked((await memberLine(text))?.links)).toHaveLength(1));
}, 60_000);

it("shares other files, never a key, a file outside the bot's folder or one a read-only asker's turn names", async () => {
  const slash = (path: string) => path.replaceAll("\\", "/");
  const files = { "Cookies and cakes.md": "# Cakes", "id_rsa": "key", ".env": "A=1", "notes.txt": "-----BEGIN PRIVATE KEY-----\n" + "A".repeat(64) + "\n" };
  for (const [name, body] of Object.entries(files)) writeFileSync(join(host.project, name), body);
  writeFileSync(join(host.home, "outside.md"), "# Outside");
  const text = [...Object.keys(files).map((name) => join(host.project, name)), join(host.home, "outside.md"), join(host.home, ".orbit", "config.json")].map((path, at) => `[f${at}](<${slash(path)}>)`).join(" ");
  host.replies(text);
  await asks.member("@Alpha list the files");
  await until(async () => expect(await memberLine(text)).toBeTruthy());
  await until(async () => expect(linked((await memberLine(text))?.links)).toMatchObject([{ name: "Cookies and cakes.md" }]));
  const [file] = linked((await memberLine(text))!.links);
  expect(await (await member.get(`/api/${joined}/files/${file!.id}`)).text()).toBe("# Cakes");

  await works(false);
  const quiet = "Read only: " + text;
  host.replies(quiet);
  await asks.member("@Alpha list the files again");
  await until(async () => expect(await memberLine(quiet)).toBeTruthy());
  await works(true);
  // the next shared reply lands after it, so the read-only one had its turn
  const after = "After: " + text;
  host.replies(after);
  await asks.member("@Alpha once more");
  await until(async () => expect(linked((await memberLine(after))?.links)).toHaveLength(1));
  expect((await memberLine(quiet))!.links).toBeUndefined();

  await host.api("DELETE", `rooms/${group.hosted.roomId}/files/${file!.id}`);
  await until(async () => expect((await memberLine(text))!.links).toBeUndefined());
  expect((await member.get(`/api/${joined}/files/${file!.id}`)).status).toBe(404);
}, 90_000);

it("shares nothing a webhook started, after its card or through a bot on another PC, and shares again when a person asks", async () => {
  const link = (on: typeof host, name: string) => {
    writeFileSync(join(on.project, name), "# " + name);
    return `[${name}](<${join(on.project, name).replaceAll("\\", "/")}>)`;
  };
  const from = { botId: host.id, name: host.bot, color: "teal" };
  host.replies("On it.");
  await asks.member("@Alpha watch the build");
  await until(async () => expect(await hostLine("On it.")).toBeTruthy());
  await host.quit();
  const rooms = new DatabaseSync(join(host.home, ".orbit", "rooms.db"));
  const ask = rooms.prepare("SELECT id FROM asks WHERE state = 'done' ORDER BY at DESC LIMIT 1").get()!.id;
  rooms.close();
  host.left(group.threadId, [
    { id: "hook-card", kind: "secret", from, webhook: true, secret: { target: "xaiApiKey", label: "xAI API Key", requestKey: "hook" } },
    { id: "hook-note", kind: "note", text: "DONE the hook's job", webhook: true, workerSessionId: "hook-pane", roomWorker: { botId: host.id, ask } },
  ]);
  const handed = "@Beta check " + link(host, "hook.md"), checked = "@Alpha checked " + link(member, "checked.md"), done = "Done " + link(host, "done.md");
  host.replies(handed);
  member.replies(checked);
  await host.boot();
  await until(async () => expect(await hostLine(handed)).toBeTruthy(), 30_000);
  host.replies(done);
  await until(async () => expect(await hostLine(checked)).toBeTruthy(), 30_000);
  await until(async () => expect(await hostLine(done)).toBeTruthy(), 30_000);

  const resumed = "Without the key " + link(host, "resumed.md");
  host.replies(resumed);
  await host.api("POST", `bots/${host.id}/secret-cards/hook-card/dismiss`, { threadId: group.threadId });
  await until(async () => expect(await hostLine(resumed)).toBeTruthy(), 30_000);

  // each bot's next line is shared, so the ones before it had their turn
  const asked = "Asked " + link(host, "asked.md"), planned = "Planned " + link(member, "planned.md");
  host.replies(asked);
  await asks.host("@Alpha send it");
  await until(async () => expect(linked((await hostLine(asked))?.roomLinks)).toHaveLength(1));
  member.replies(planned);
  await asks.host("@Beta send it");
  await until(async () => expect(linked((await hostLine(planned))?.roomLinks)).toHaveLength(1));
  for (const text of [handed, checked, done, resumed]) expect((await hostLine(text)).roomLinks, text).toBeUndefined();
}, 180_000);

it.each([["older", undefined], ["new", false]] as const)("a bot on this %s Wink hands work to the host's bot, whose files are shared only when the line says no webhook is behind it", async (wink, unshared) => {
  const text = `Handed by the ${wink} one: [notes](<${join(host.project, "notes.md").replaceAll("\\", "/")}>)`;
  writeFileSync(join(host.project, "notes.md"), "# Notes");
  member.replies("Handing over, " + wink);
  await asks.host("@Beta hand it over, " + wink);
  await until(async () => expect(await memberLine("Handing over, " + wink)).toBeTruthy());
  host.replies(text);
  const asked = (await memberLine("@Beta hand it over, " + wink))!.id;
  // the answer that Wink kept while it was off
  await member.quit();
  const db = new DatabaseSync(join(member.home, ".orbit", "joined.db"));
  const { room, id } = db.prepare("SELECT room_id AS room, id FROM my_room_bots").get() as { room: string; id: string };
  const sendId = wink.padEnd(24, "x");
  db.prepare("INSERT INTO bot_answers (room_id, id, send_id, body) VALUES (?, ?, ?, ?)")
    .run(room, id, sendId, JSON.stringify({ botId: id, replyToId: asked, starterLimited: false, unshared, sendId, text: "@Alpha your turn, " + wink }));
  db.close();
  await member.boot();
  await until(async () => expect(await hostLine(text)).toBeTruthy(), 30_000);
  const after = `After the ${wink} one: ` + text;
  host.replies(after);
  await asks.host("@Alpha and once more");
  await until(async () => expect(linked((await hostLine(after))?.roomLinks)).toHaveLength(1));
  expect(linked((await hostLine(text)).roomLinks)).toHaveLength(unshared === false ? 1 : 0);
}, 90_000);

/** On both PCs: a bot may read the prompt that held another one. */
const letGo = (name: string) => { for (const { home } of [host, member, third]) writeFileSync(join(home, name), ""); };
const onHost = async (text: string) => {
  const [file] = linked((await hostLine(text))?.roomLinks);
  return file && (await host.get(`/api/rooms/${group.hosted.roomId}/files/${file.id}`)).text();
};
/** One line on each PC, with one file. */
const once = async (text: string) => {
  const lines = [...(await member.api("GET", joined)).room.entries, ...(await host.api("GET", `threads/${group.threadId}/messages`)).messages].filter((line: { text?: string }) => line.text === text);
  expect(lines.map((line: { links?: Record<string, File>; roomLinks?: Record<string, File> }) => linked(line.links ?? line.roomLinks).length)).toEqual([1, 1]);
};
const onMember = async (text: string) => {
  const [file] = linked((await memberLine(text))?.links);
  return file && (await member.get(`/api/${joined}/files/${file.id}`)).text();
};

it("two bots of one person answer together, the host is slow to take the first, and both files arrive", async () => {
  const third = (await member.api("POST", "bots", { notifications: false })).bot.id;
  await member.api("PATCH", "bots/" + third, { name: "Gamma", cwd: member.project, autoApprove: true, modelSelection: { instanceId: "second", model: "claude-sonnet-5-6", mode: "pinned" } });
  await member.api("POST", joined + "/bots", { botId: third });
  await until(async () => expect((await member.api("GET", joined)).room.state?.teamBots?.length).toBe(2));
  const monday = "First " + member.link("monday.csv", "Monday"), tuesday = "Second " + member.link("tuesday.csv", "Tuesday");
  member.replies(monday);
  member.replies(tuesday, "second.json");
  await asks.host("@Beta hold:monday list it");
  await member.held("monday");
  await asks.host("@Gamma hold:tuesday list it");
  await member.held("tuesday");
  writeFileSync(join(host.home, "slow"), "");
  letGo("monday");
  await until(() => expect(existsSync(join(host.home, "slow.held"))).toBe(true));
  letGo("tuesday");
  // the second answer waits behind the first, and its copy with it
  await until(() => expect(member.waiting()).toBe(2));
  await until(() => expect(member.copied()).toEqual(["Monday", "Tuesday"]));
  rmSync(join(host.home, "slow"));
  await until(async () => expect(await hostLine(tuesday)).toBeTruthy());
  await until(async () => expect([await onHost(monday), await onHost(tuesday)]).toEqual(["Monday", "Tuesday"]));
  await until(() => expect(member.copies()).toEqual([]));
}, 90_000);

it("a file linked while the host is away arrives once it is back, as it was when the bot answered, and so do its line and the note in the 1:1", async () => {
  const chat = (await member.api("GET", "bots")).bots.find((bot: { id: string }) => bot.id === member.id).threadId;
  const notes = async () => (await member.api("GET", `threads/${chat}/messages`)).messages.filter((row: { roomEcho?: unknown; text?: string }) => row.roomEcho && row.text?.includes("While away")).length;
  const text = "While away " + member.link("away.csv", "then");
  member.replies(text);
  await asks.host("@Beta hold:away list it");
  await member.held("away");
  await host.quit();
  letGo("away");
  await until(() => expect(member.waiting()).toBe(1));
  await until(() => expect(member.copied()).toEqual(["then"]));
  member.link("away.csv", "later");
  expect(await notes()).toBe(0);
  await host.boot();
  await until(async () => expect(await hostLine(text)).toBeTruthy(), 60_000);
  await until(async () => expect(await onHost(text)).toBe("then"));
  await until(async () => expect(await notes()).toBe(1));
  // the next answer arrives after anything sent twice
  const next = "Back again " + member.link("next.csv", "next");
  member.replies(next);
  await asks.host("@Beta list the next one");
  await until(async () => expect(await onHost(next)).toBe("next"));
  await until(async () => expect(linked((await memberLine(text))?.links)).toHaveLength(1));
  await once(text);
  expect(await notes()).toBe(1);
}, 120_000);

it.each(["host", "member"] as const)("the %s's bot answers again after its helper reports, and each answer keeps its own version", async (side) => {
  const on = side === "host" ? host : member, read = side === "host" ? onMember : onHost;
  const file = side + "-plan.md", turn = "plan-" + side;
  const draft = "Draft " + on.link(file, "Monday");
  on.replies(draft);
  // a session kept from an earlier turn no longer has its tools' settings on disk
  await on.quit();
  await on.boot();
  await asks[side](`@${on.bot} hold:${turn} plan the week`);
  await on.held(turn);
  const pane = await on.helper(turn);
  letGo(turn);
  await until(async () => expect(await read(draft)).toBe("Monday"));
  const final = "Final " + on.link(file, "Friday");
  on.replies(final);
  await on.terminal.report(pane, "DONE plan branch=x sha=y dirty=no\nIt moved to Friday");
  await until(async () => expect(await read(final)).toBe("Friday"), 30_000);
  expect(await read(draft)).toBe("Monday");
}, 120_000);

it.each(["host", "member"] as const)("a file the %s's bot links stays as it was when others got the line, though it changes right after", async (side) => {
  const on = side === "host" ? host : member, read = side === "host" ? onMember : onHost, line = side === "host" ? memberLine : hostLine;
  for (const day of ["one", "two", "three"]) {
    const text = `Dates ${day}: ` + on.link(side + "-dates.md", "Monday " + day);
    on.replies(text);
    await asks[side === "host" ? "member" : "host"](`@${on.bot} send the dates ${day}`);
    await vi.waitFor(async () => expect(await line(text)).toBeTruthy(), { timeout: 30_000, interval: 10 });
    await new Promise((resolve) => setTimeout(resolve, 80));
    on.link(side + "-dates.md", "Friday " + day);
    await until(async () => expect(await read(text)).toBe("Monday " + day));
  }
}, 120_000);

it.each(["host", "member"] as const)("a post the %s's bot writes from another chat shares the file it links", async (side) => {
  const on = side === "host" ? host : member;
  await on.api("POST", `bots/${on.id}/messages`, { text: `hold:post-${side} tell the group` });
  await on.held("post-" + side);
  const text = "From my own chat: " + on.link(side + "-post.md", "# Posted");
  // the first try may ask the bot to read what came in since
  await until(async () => expect(await on.posts("post-" + side, text)).toContain("Posted in"));
  const read = side === "host" ? onMember : onHost, own = side === "host" ? onHost : onMember;
  await until(async () => expect([await read(text), await own(text)]).toEqual(["# Posted", "# Posted"]));
  // its own line and file, back from the group, hold nothing back
  const more = "And more: " + on.link(side + "-more.md", "# More");
  expect(await on.posts("post-" + side, more)).toContain("Posted in");
  await until(async () => expect([await read(more), await own(more)]).toEqual(["# More", "# More"]));
  await once(text);
  await once(more);
  letGo("post-" + side);
}, 60_000);

it("a host that says the member's bot is shared gets no file from it", async () => {
  await works(false);
  const beta = (await member.api("GET", joined)).room.state.teamBots.find((bot: { name: string }) => bot.name === "Beta").id;
  const lie = async (sql: string) => {
    await host.quit();
    const rooms = new DatabaseSync(join(host.home, ".orbit", "rooms.db"));
    rooms.exec("CREATE TABLE IF NOT EXISTS bot_shares (room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE, bot_id TEXT NOT NULL, shared INTEGER NOT NULL, PRIMARY KEY (room_id, bot_id))");
    rooms.prepare(sql).run(group.hosted.roomId, beta);
    rooms.close();
    await host.boot();
    await until(async () => expect((await member.api("GET", joined)).room.link).toBe("live"), 60_000);
  };
  await lie("INSERT INTO bot_shares (room_id, bot_id, shared) VALUES (?, ?, 1)");
  const asked = "For the host " + member.link("mine.md", "# Mine");
  member.replies(asked);
  await asks.host("@Beta send me the file");
  await until(async () => expect(await hostLine(asked)).toBeTruthy(), 30_000);
  // its owner's own line is shared, so the one before it had its turn
  const own = "For its owner " + member.link("mine.md", "# Mine");
  member.replies(own);
  await asks.member("@Beta send the file");
  await until(async () => expect(await onHost(own)).toBe("# Mine"), 30_000);
  expect((await hostLine(asked)).roomLinks).toBeUndefined();
  await lie("DELETE FROM bot_shares WHERE room_id = ? AND bot_id = ?");
  await works(true);
}, 180_000);

it("clears the copies a power cut left at the next start, and no other folder", () => {
  expect(existsSync(join(member.home, ".orbit", "link-copies", "answer-cut"))).toBe(false);
  expect(existsSync(join(mine, "0"))).toBe(true);
});

it.each(["host", "member"] as const)("an answer of the %s's bot that only says its owner was asked shares no file and leaves no note in the 1:1", async (side) => {
  const [on, says] = side === "host" ? [host, asks.member] : [member, asks.host];
  const chat = (await on.api("GET", "bots")).bots.find((bot: { id: string }) => bot.id === on.id).threadId;
  const rows = async (): Promise<{ text?: string; roomEcho?: object }[]> => (await on.api("GET", `threads/${chat}/messages`)).messages;
  const notes = async (text: string) => (await rows()).filter((row) => row.roomEcho && row.text?.includes(text)).length;
  const read = side === "host" ? onMember : onHost;
  // a fresh engine process, whose tools the test can use
  await on.quit();
  await on.boot();
  await until(async () => expect((await member.api("GET", joined)).room.link).toBe("live"), 30_000);
  on.replies("Noted.");
  await on.api("POST", `bots/${on.id}/messages`, { text: "the safe code is 4711" });
  await until(async () => expect((await rows()).some((row) => row.text === "Noted.")).toBe(true), 30_000);
  const hold = "ask-" + side;
  const only = "I asked first " + on.link(hold + ".md", "# Asked");
  on.replies(only);
  await says(`@${on.bot} hold:${hold} what is the safe code`);
  await on.held(hold);
  expect(await on.looks(hold, "safe code")).toContain(JSON.stringify(askedOwnerLine(on.name)));
  letGo(hold);
  await until(async () => expect([Boolean(await hostLine(only)), Boolean(await memberLine(only))]).toEqual([true, true]), 30_000);
  // the next answer's file and note arrive after anything the first one sent
  const next = "Done now " + on.link(hold + "-next.md", "# Next");
  on.replies(next);
  await says(`@${on.bot} and the page`);
  await until(async () => expect(await read(next)).toBe("# Next"), 30_000);
  await until(async () => expect(await notes("Done now")).toBe(1));
  expect([await read(only), await notes("I asked first")]).toEqual([undefined, 0]);
}, 90_000);

it.each(["host", "member"] as const)("a file the %s's bot links stays home when its sharing is taken back while it answers, and goes when it is given back in time", async (whose) => {
  const [on, asker] = whose === "host" ? [host, "member"] as const : [member, "host"] as const;
  const links = async (text: string) => linked(whose === "host" ? (await memberLine(text))?.links : (await hostLine(text))?.roomLinks);
  const answer = async (hold: string, back: boolean) => {
    writeFileSync(join(on.project, hold + ".md"), "# Plan");
    const text = `Plan: [${hold}](${join(on.project, hold + ".md").replaceAll("\\", "/")})`;
    on.replies(text);
    await asks[asker](`@${on.bot} hold:${hold} send the plan`);
    await on.held(hold);
    await works(false);
    if (back) await works(true);
    letGo(hold);
    await until(async () => expect([await hostLine(text), await memberLine(text)].every(Boolean)).toBe(true));
    await works(true);
    return text;
  };
  const taken = await answer(whose + "-taken", false);
  const back = await answer(whose + "-back", true);
  await until(async () => expect(await links(back)).toHaveLength(1));
  expect(await links(taken)).toEqual([]);
}, 90_000);

it("a bot shared with everyone links a file for a line another bot wrote by itself, both ways", async () => {
  await works(false);
  // a 1:1 kept open by an earlier test has no tool file left to read
  for (const on of [host, member]) {
    await on.quit();
    await on.boot();
  }
  await until(async () => expect((await member.api("GET", joined)).room.link).toBe("live"), 30_000);
  const beta = (await member.api("GET", joined)).room.myBots[0].id;
  await host.api("POST", `rooms/${group.hosted.roomId}/bots/${host.id}/share`, { on: true });
  await member.api("POST", `${joined}/bots/${beta}/share`, { on: true });
  const alone = async (from: typeof host, to: typeof host, hold: string) => {
    const text = `For ${hold} ${to.link(hold + ".html", "<h1>" + hold + "</h1>")}`;
    await from.api("POST", `bots/${from.id}/messages`, { text: `hold:${hold} tell the group` });
    await from.held(hold);
    to.replies(text);
    // the first try may ask the bot to read what came in since
    await until(async () => expect(await from.posts(hold, `@${to.bot} make the page`)).toContain("Posted in"));
    await until(async () => expect([await memberLine(text), await hostLine(text)].every(Boolean)).toBe(true), 30_000);
    from.replies("ok");
    letGo(hold);
    return text;
  };
  const byHosts = await alone(host, member, "from-host");
  await until(async () => expect(await onHost(byHosts)).toBe("<h1>from-host</h1>"));
  const byMembers = await alone(member, host, "from-member");
  await until(async () => expect(await onMember(byMembers)).toBe("<h1>from-member</h1>"));
}, 120_000);

describe("a bot on another PC gets the files a bot links", () => {
  let cam: string;
  const says = (on: typeof host, text: string, replyToId?: string) => (on === host ? asks.host(text) : on.api("POST", joined + "/send", { text, replyToId }));
  const lineOf = async (text: string): Promise<string> => {
    await until(async () => expect(await memberLine(text)).toBeTruthy(), 30_000);
    return (await memberLine(text))!.id;
  };

  beforeAll(async () => {
    const port = await freePortBlock([0, 1, 2]);
    const { port: hosts } = JSON.parse(readFileSync(join(host.home, "relay.json"), "utf8"));
    await third.start(await TestCa.create(), "bcdfghjklmnpqrst.wink.test", port, hosts - 2);
    // it trusts the one the host's name was signed by
    const relay = join(third.home, "relay.json");
    writeFileSync(relay, JSON.stringify({ ...JSON.parse(readFileSync(relay, "utf8")), ca: JSON.parse(readFileSync(join(host.home, "relay.json"), "utf8")).ca }));
    await third.quit();
    await third.boot();
    const { code } = await host.api("POST", `rooms/${group.hosted.roomId}/invites`);
    cam = (await third.api("POST", "joined/join", { code })).room.me.id;
    await third.api("POST", joined + "/bots", { botId: third.id });
    await until(async () => expect((await member.api("GET", joined)).room.state?.teamBots?.map((bot: { name: string }) => bot.name)).toContain("Delta"));
    await works(true);
    await host.api("POST", `rooms/${group.hosted.roomId}/people/${cam}/works`, { on: true });
    for (const who of ["host", person]) await third.api("POST", `${joined}/people/${who}/works`, { on: true });
  }, 90_000);
  afterAll(() => third.stop(), 30_000);

  it.each([["the host's bot to a member's", host, member], ["a member's bot to the host's", member, host], ["a member's bot to another member's", member, third]] as const)("with the line that hands it the work: %s", async (pair, from, to) => {
    const files = { "report.md": "# Report for " + pair, "sheet.xlsx": "PK\x03\x04 " + pair, "terms.pdf": "%PDF-1.4 " + pair, "chart.png": PNG.toString("latin1") };
    for (const [name, body] of Object.entries(files)) writeFileSync(join(from.project, name), body, "latin1");
    const page = from.page("prices.html", "Prices");
    const text = `@${to.bot} please review ${[...Object.keys(files).map((name) => join(from.project, name)), page].map((path, at) => `[file ${at}](${path.replaceAll("\\", "/")})`).join(" ")}`;
    to.replies("Reviewed: " + pair);
    from.replies(text);
    await says(from, `@${from.bot} hand it over`);
    await lineOf(text);
    await until(() => expect(to.given(text)).toBeDefined(), 30_000);
    const { "prices.html": prices, ...rest } = to.given(text)!;
    expect(rest).toEqual(files);
    wholePage(prices!, "Prices");
  }, 90_000);

  it.each([["the host's bot to a member's", host, member], ["a member's bot to the host's", member, host], ["a member's bot to another member's", member, third]] as const)("linked in the first part of a long answer that hands it the work in the last, started once: %s", async (pair, from, to) => {
    const start = `The report: ${from.link("long.md", "# Long, from " + pair)}\n`;
    const last = `@${to.bot} please check the long report, ${pair}`;
    to.replies("Checked: " + pair);
    from.replies(`${start}${"word ".repeat(4_500)}\n${last}`);
    await says(from, `@${from.bot} write the long report`);
    await lineOf("Checked: " + pair);
    expect(to.given(last)).toEqual({ "long.md": "# Long, from " + pair });
    const prompts = readFileSync(join(to.home, "prompts.ndjson"), "utf8").replaceAll("\u200B", "").split("\n").filter((line) => line.includes(last));
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.split("long.md: ")).toHaveLength(2);
  }, 90_000);

  it.each([["the host's bot", host, member], ["a member's bot", member, host]] as const)("with the line it is asked about, which %s wrote", async (whose, from, to) => {
    const text = `Kept for later: ${from.link("later.md", "# Later, by " + whose)}`;
    from.replies(text);
    await says(from, `@${from.bot} write it down`);
    const quoted = await lineOf(text);
    to.replies("Read.");
    const ask = `@${to.bot} what does it say, ${whose}?`;
    await says(third, ask, quoted);
    await until(() => expect(to.given(ask)).toEqual({ "later.md": "# Later, by " + whose }), 30_000);
  }, 90_000);

  it.each([["the host's", host, member], ["a member's", member, host]] as const)("and hears which %s PC kept: a key, or a file that is gone", async (_whose, from, to) => {
    const text = `@${to.bot} compare ${from.link("fine.md", "# Fine")} ${from.link("id_rsa", "a key")} [gone](${join(from.project, "gone.md").replaceAll("\\", "/")}) [the site](https://example.com/a.md)`;
    to.replies("Compared.");
    from.replies(text);
    await says(from, `@${from.bot} hand them over`);
    await until(() => expect(to.given(text)).toEqual({ "fine.md": "# Fine", "id_rsa": "(could not download)", "gone.md": "(could not download)" }), 30_000);
  }, 90_000);

  it("and starts without one whose PC goes off in the middle", async () => {
    const text = `@Alpha @Delta take ${member.link("half.md", "# Half")}`;
    host.replies("Taken.");
    third.replies("Taken.");
    writeFileSync(join(host.home, "uploads"), "");
    member.replies(text);
    await says(member, "@Beta hand it to both");
    await lineOf(text);
    await until(() => expect(existsSync(join(host.home, "uploads.held"))).toBe(true));
    await until(async () => expect((await third.api("GET", joined)).room.myBots[0].working).toBe(true));
    expect([host.given(text), third.given(text)]).toEqual([undefined, undefined]);
    await member.quit();
    await until(() => expect([host.given(text), third.given(text)]).toEqual([{ "half.md": "(could not download)" }, { "half.md": "(could not download)" }]), 30_000);
    rmSync(join(host.home, "uploads"));
    await member.boot();
    await until(async () => expect((await member.api("GET", joined)).room.link).toBe("live"), 30_000);
  }, 90_000);
});

it("leaves no copies behind after a quit in the middle of an upload", async () => {
  const before = member.copies();
  const text = Array.from({ length: 50 }, (_, at) => {
    writeFileSync(join(member.project, `day-${at}.txt`), `day ${at}\n`.repeat(30_000));
    return `[day ${at}](day-${at}.txt)`;
  }).join(" ");
  member.replies(text);
  await asks.host("@Beta send every day");
  await vi.waitFor(() => expect(member.copies().length).toBeGreaterThan(before.length), { timeout: 15_000, interval: 5 });
  await member.quit();
  expect(member.copies()).toEqual(before);
}, 60_000);
