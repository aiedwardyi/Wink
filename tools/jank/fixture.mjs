import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { crc32, deflateSync } from "node:zlib";

import { api, ENGINES, engineConfig, fixtureDir, runDir, startServer } from "./app.mjs";
import { killTree, log, sleep, writeJson } from "./lib.mjs";

const NAMES = ["Atlas", "Juno", "Orion", "Vega", "Lyra", "Nova", "Iris", "Echo", "Rhea", "Talos", "Cyra", "Dorian", "Elio", "Faye", "Gale", "Hale", "Indra", "Jett", "Kai", "Luma", "Mira", "Nash", "Opal", "Pike", "Quill", "Rune", "Sage", "Tess", "Umber", "Vale", "Wren", "Xan", "Yara", "Zane", "Arlo", "Bryn", "Cove", "Dune", "Ember", "Flint"];
export const LONG_ROWS = 5000;
const PICTURES = 80;

let seed = 20261208;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (list) => list[Math.floor(rand() * list.length)];
const between = (low, high) => low + Math.floor(rand() * (high - low + 1));

function png(width, height, hue) {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const at = y * (width * 3 + 1);
    for (let x = 0; x < width; x++) {
      const stripe = ((x >> 4) + (y >> 4)) & 1 ? 40 : 0;
      rows[at + 1 + x * 3] = (hue + x) & 255;
      rows[at + 2 + x * 3] = (y + stripe) & 255;
      rows[at + 3 + x * 3] = (hue * 3 + x + y) & 255;
    }
  }
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length);
    head.write(type, 4, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "ascii"), data])));
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

const WORDS = "the worker pane sidebar build release memory cache thread render layout server handler queue stream token chat code diff commit branch test retry folder picture timeline label status update window session engine model effort usage limit check path route event state store batch frame".split(" ");
const sentence = () => { const words = Array.from({ length: between(6, 18) }, () => pick(WORDS)); words[0] = words[0][0].toUpperCase() + words[0].slice(1); return words.join(" ") + pick([".", ".", ".", "?"]); };
const paragraph = () => Array.from({ length: between(1, 4) }, sentence).join(" ");
const ASKS = ["Can you check why the build fails on Windows?", "The sidebar jumps when a worker finishes, can you look?", "Ship the retry fix and tell me when it is green.", "Why is the Code tab slow on big diffs?", "Make the timeline show pictures again.", "Run the tests and fix what breaks.", "Look at the memory use after an hour.", "Can you review PR 2591?", "Start two workers on the release notes.", "What changed since yesterday?"];

function reply(sources, repo) {
  const parts = [paragraph()];
  const roll = rand();
  if (roll < 0.35) {
    const file = pick(sources);
    const lines = file.text.split("\n");
    const start = between(0, Math.max(0, lines.length - 40));
    parts.push("```" + (file.path.endsWith(".tsx") ? "tsx" : "ts") + "\n" + lines.slice(start, start + between(8, 40)).join("\n") + "\n```");
  } else if (roll < 0.6) {
    parts.push(Array.from({ length: between(3, 7) }, () => `- \`${pick(WORDS)}\` ${sentence()}`).join("\n"));
  } else if (roll < 0.68) {
    parts.push("| File | Change |\n|---|---|\n" + Array.from({ length: between(3, 6) }, () => `| ${pick(sources).path} | ${sentence()} |`).join("\n"));
  }
  if (rand() < 0.15) parts.push(`See [${pick(sources).path.split("/").pop()}](${join(repo, pick(sources).path)}).`);
  parts.push(paragraph());
  return parts.join("\n\n");
}

const TOOLS = [["Read", "Read"], ["Edit", "Edit"], ["Bash", "Bash"], ["Grep", "Grep"], ["Write", "Write"], ["Glob", "Glob"]];

function conversation(threadId, rows, start, sources, repo, pictures) {
  const out = [];
  let parent = null;
  let at = start;
  let n = 0;
  const push = (message) => {
    const id = `${threadId.slice(0, 8)}-${(n++).toString(36).padStart(5, "0")}`;
    out.push({ ...message, id, at, parentId: parent });
    parent = id;
    at += between(2_000, 90_000);
  };
  while (out.length < rows) {
    const picture = pictures.length && rand() < 0.08 ? pick(pictures) : null;
    push({ role: "user", kind: "text", text: picture ? `${pick(ASKS)}\n\n<attached-image path="${picture}" />` : pick(ASKS) });
    for (let k = between(2, 6); k > 0 && out.length < rows; k--) {
      const [name, verb] = pick(TOOLS);
      push({ role: "bot", kind: "activity", tool: { name, verb, ok: rand() > 0.05, summary: pick(sources).path, durationMs: between(20, 4000) } });
    }
    if (out.length < rows) {
      const shot = pictures.length && rand() < 0.03 ? `\n\n![screenshot](/api/attachments/${pick(pictures).split(/[\\\\/]/).pop()})` : "";
      push({ role: "bot", kind: "text", text: reply(sources, repo) + shot, engine: "claudeAgent" });
    }
  }
  return out.slice(0, rows);
}

function timeline(threadId, messages, pictures) {
  const users = messages.filter((message) => message.role === "user");
  const lines = ["# Decisions", ""];
  const day = Date.UTC(2026, 9, 10);
  for (let n = 0; n < 60; n++) {
    const at = day + n * 26 * 3600_000 + between(0, 3600_000);
    const stamp = new Date(at).toISOString().slice(0, 16).replace("T", " ");
    lines.push(`## ${stamp} | ${sentence().slice(0, 48)} | current`, `- Picked: ${sentence().slice(0, 60)}`, `- Over: ${pick(WORDS)} first; ${pick(WORDS)} later`);
    if (n % 3 === 0 && pictures.length) lines.push(`- Picture: ${pick(pictures).split(/[\\\\/]/).pop()} (${pick(WORDS)} option)`);
    lines.push(`- Said: "${sentence().slice(0, 70)}"`);
    if (n % 2 === 0) { const message = pick(users); lines.push(`- Thread: ${threadId}`, `- Message: ${message.id}`); }
    lines.push(`- At: ${at}`, "");
  }
  return lines.join("\n");
}

const git = (repo, ...args) => execFileSync("git", ["-c", "user.name=jank", "-c", "user.email=jank@localhost", "-c", "core.autocrlf=false", ...args], { cwd: repo, windowsHide: true, encoding: "utf8" });

// 25 real source files: the launch commit holds them with pieces missing, the workers' changes put the pieces back.
function repoFixture(cfg, run) {
  const listed = git(cfg.root, "ls-files", "server/*.ts", "src/components/*.tsx").split("\n").filter((path) => path && !path.includes(".test.") && !path.includes("/testing/"));
  const sized = listed.map((path) => ({ path, text: readFileSync(join(cfg.root, path), "utf8").replace(/\r\n/g, "\n") })).map((file) => ({ ...file, lines: file.text.split("\n").length }));
  const big = sized.filter((file) => file.lines > 1600).sort((a, b) => a.path.localeCompare(b.path))[0];
  const rest = sized.filter((file) => file.lines >= 150 && file.lines <= 900).sort((a, b) => a.path.localeCompare(b.path));
  const files = [big, ...rest.filter((_, n) => n % Math.max(1, Math.floor(rest.length / 24)) === 0).slice(0, 24)];
  const repo = join(run, "repo");
  rmSync(repo, { recursive: true, force: true });
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  files.forEach((file, n) => {
    const lines = file.text.split("\n");
    const base = n === 0 ? [...lines.slice(0, 200), ...lines.slice(1300)] : lines.filter((_, k) => k % 11 > 2 || k < 5);
    mkdirSync(join(repo, file.path, ".."), { recursive: true });
    writeFileSync(join(repo, file.path), base.join("\n"));
  });
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "launch point");
  git(repo, "checkout", "-q", "-b", "work");
  const steps = Array.from({ length: 15 }, (_, k) => ({ message: `worker step ${k + 1}`, files: {} }));
  files.forEach((file, n) => { steps[n % 15].files[file.path] = file.text; });
  writeJson(join(run, "changes.json"), steps);
  return files;
}

export async function buildFixture(cfg) {
  const run = runDir(cfg);
  rmSync(run, { recursive: true, force: true });
  rmSync(fixtureDir(cfg), { recursive: true, force: true });
  mkdirSync(join(run, "data"), { recursive: true });
  engineConfig(run);
  const sources = repoFixture(cfg, run);
  const repo = join(run, "repo");
  const server = await startServer(cfg, run);
  let bots;
  const pictures = [];
  try {
    const { instances } = await api(server, "GET", "/api/instances");
    const engines = Object.keys(ENGINES);
    for (const [n, name] of NAMES.entries()) {
      const instanceId = n === 0 ? "claude" : n % 3 === 0 ? "codex" : engines[n % engines.length];
      const models = instances.find((entry) => entry.instanceId === instanceId)?.models;
      const model = models?.default || models?.options?.[0]?.id;
      await api(server, "POST", "/api/bots", { name, title: `${instanceId} stub`, cwd: repo, modelSelection: { mode: "pinned", instanceId, model } });
    }
    for (let n = 0; n < PICTURES; n++) {
      const res = await fetch(`http://127.0.0.1:${server.port}/api/attachments`, { method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "image/png" }, body: png(480, 300, n * 37) });
      if (!res.ok) throw new Error(`POST /api/attachments: ${res.status}`);
      pictures.push((await res.json()).path);
    }
    bots = (await api(server, "GET", "/api/bots?messages=0")).bots.map(({ id, name, threadId }) => ({ id, name, threadId }));
  } finally {
    killTree(server.pid);
  }
  await sleep(1500);
  const db = new DatabaseSync(join(run, "data", "messages.db"));
  const insert = db.prepare("INSERT OR REPLACE INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const leaf = db.prepare("INSERT OR REPLACE INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?)");
  let total = 0;
  const longBot = bots.find((bot) => bot.name === NAMES[0]);
  let longMessages = [];
  db.exec("BEGIN");
  for (const [n, bot] of bots.entries()) {
    const rows = bot === longBot ? LONG_ROWS : 40 + ((n * 97) % 360);
    const start = Date.UTC(2026, 9, 1) + n * 3600_000;
    const messages = conversation(bot.threadId, rows, start, sources, repo, bot === longBot ? pictures : pictures.slice(0, 4));
    db.prepare("DELETE FROM messages WHERE thread_id = ?").run(bot.threadId);
    for (const message of messages) insert.run(bot.threadId, message.id, message.at, message.role, message.kind, message.text ?? null, JSON.stringify(message));
    leaf.run(bot.threadId, messages.at(-1).id);
    if (bot === longBot) longMessages = messages;
    total += messages.length;
  }
  db.exec("COMMIT");
  db.close();
  const memory = join(run, "data", "workspaces", longBot.id, "memory");
  mkdirSync(memory, { recursive: true });
  writeFileSync(join(memory, "decisions.md"), timeline(longBot.threadId, longMessages, pictures));
  writeJson(join(run, "fixture.json"), { long: longBot, bots, pictures: pictures.length, rows: total, files: sources.map((file) => file.path) });
  cpSync(run, fixtureDir(cfg), { recursive: true });
  log("fixture", bots.length, "bots", total, "rows", sources.length, "files");
}
