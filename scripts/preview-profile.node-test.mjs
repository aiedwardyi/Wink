import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { seedPreview } from "./preview-profile.mjs";

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "wink-copy-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const source = join(home, ".orbit");
  const desktop = join(home, "Wink Preview");
  const data = join(desktop, "data");
  await mkdir(data, { recursive: true });
  await mkdir(join(source, "workspaces", "garden"), { recursive: true });
  await mkdir(join(source, "attachments"));
  await writeFile(join(source, "attachments", "photo"), "picture");
  const memory = join("workspaces", "garden", "MEMORY.md");
  await writeFile(join(source, memory), "one note");
  return { home, source, desktop, data, memory };
}

test("first run copies a live WAL database and memory once, without following links", async t => {
  const { home, source, desktop, data, memory } = await fixture(t);
  await symlink(join(source, "workspaces"), join(source, "link"), "junction");
  const db = new DatabaseSync(join(source, "messages.db"));
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE chat(body); INSERT INTO chat VALUES ('hello')");
    const before = await readFile(join(source, "messages.db-wal"));
    await seedPreview(home, desktop);
    assert.deepEqual(await readFile(join(source, "messages.db-wal")), before);
    const copied = new DatabaseSync(join(data, "messages.db"));
    try {
      assert.equal(copied.prepare("SELECT body FROM chat").get().body, "hello");
    } finally {
      copied.close();
    }
    assert.ok(!(await readdir(data)).includes("link"));
    assert.equal(await readFile(join(data, "attachments", "photo"), "utf8"), "picture");
    assert.equal(await readFile(join(data, memory), "utf8"), "one note");
    await writeFile(join(data, memory), "preview edit");
    await seedPreview(home, desktop);
    assert.equal(await readFile(join(data, memory), "utf8"), "preview edit");
    assert.equal(await readFile(join(source, memory), "utf8"), "one note");
  } finally {
    db.close();
  }
});

test("the copy leaves out rebuilt data, keeps the bot, chat and Memory, and redirects saved paths in the copy only", async t => {
  const { home, source, desktop, data, memory } = await fixture(t);
  const bots = JSON.stringify([{ cwd: join(source, "workspaces", "garden") }]);
  await writeFile(join(source, "bots.json"), bots);
  await writeFile(join(source, "profile-sync.json"), JSON.stringify({ folder: source }));
  const db = new DatabaseSync(join(source, "messages.db"));
  db.exec("CREATE TABLE chat(body); INSERT INTO chat VALUES ('hello')");
  db.close();
  const account = join(source, "accounts", "acct_1");
  for (const folder of [join("google-drive", "pictures"), "native", "diag", join("accounts", "acct_1", "sessions", "2026"), join("accounts", "acct_1", "state")]) {
    await mkdir(join(source, folder), { recursive: true });
  }
  await writeFile(join(source, "google-drive", "pictures", "large.png"), Buffer.alloc(8 * 1024 ** 2));
  await writeFile(join(source, "native", "thread.ndjson"), "{}");
  await writeFile(join(source, "decisions.ndjson.1"), "{}");
  await writeFile(join(account, "sessions", "2026", "rollout.jsonl"), "{}");
  await writeFile(join(account, "state", "thread_history_1.sqlite"), "");
  await writeFile(join(account, "auth.json"), "{}");
  await seedPreview(home, desktop);
  assert.deepEqual((await readdir(data)).sort(), ["accounts", "attachments", "backup.json", "bots.json", "messages.db", "profile-sync.json", "workspaces"]);
  assert.deepEqual(await readdir(join(data, "accounts", "acct_1")), ["auth.json"]);
  const copied = new DatabaseSync(join(data, "messages.db"));
  assert.equal(copied.prepare("SELECT body FROM chat").get().body, "hello");
  copied.close();
  assert.equal(await readFile(join(data, "attachments", "photo"), "utf8"), "picture");
  assert.equal(await readFile(join(data, memory), "utf8"), "one note");
  assert.equal(JSON.parse(await readFile(join(data, "bots.json")))[0].cwd, join(data, "workspaces", "garden"));
  assert.equal(JSON.parse(await readFile(join(data, "profile-sync.json"))).folder, null);
  assert.equal(await readFile(join(source, "bots.json"), "utf8"), bots);
});

test("the copy cannot run routines, phone access or the team relay as this PC", async t => {
  const { home, source, desktop, data } = await fixture(t);
  const daily = { id: "brief", name: "Brief", prompt: "Summarize", botId: "b1", runOn: "maus", enabled: true, schedule: { type: "daily", time: "09:00", weekdays: [1] }, durationMinutes: 30, nextRunAt: 1, createdAt: 1, updatedAt: 1 };
  const wake = { ...daily, id: "wake", name: "Wake", wake: true, schedule: { type: "once", at: 5 }, nextRunAt: 5 };
  const run = { id: "waiting", routineId: "brief", routineName: "Brief", botId: "b1", runOn: "maus", status: "queued", scheduledFor: 1 };
  const routines = JSON.stringify({ routines: [daily, wake], runs: [run, { ...run, id: "done", status: "completed" }], wakeCardsFlagged: true });
  const config = JSON.stringify({ phoneRelay: { base: "team.example", enabled: true }, profile: { name: "Owner" } });
  await writeFile(join(source, "routines.json"), routines);
  await writeFile(join(source, "config.json"), config);
  await seedPreview(home, desktop);
  const copied = JSON.parse(await readFile(join(data, "routines.json")));
  assert.deepEqual(copied.routines.map(({ id, enabled, nextRunAt }) => [id, enabled, nextRunAt]), [["brief", false, null]]);
  assert.deepEqual(copied.runs.map(({ id, status }) => [id, status]), [["waiting", "cancelled"], ["done", "completed"]]);
  assert.equal(copied.wakeCardsFlagged, true);
  const settings = JSON.parse(await readFile(join(data, "config.json")));
  assert.deepEqual(settings.phoneRelay, { base: "team.example", enabled: false });
  assert.equal(settings.profile.name, "Owner");
  assert.equal(await readFile(join(source, "routines.json"), "utf8"), routines);
  assert.equal(await readFile(join(source, "config.json"), "utf8"), config);
});

const varint = number => {
  const bytes = [];
  for (; number >= 0x80; number >>>= 7) bytes.push((number & 0x7f) | 0x80);
  return [...bytes, number];
};
const field = bytes => Buffer.concat([Buffer.from(varint(bytes.length)), bytes]);
const stored = (origin, key) => Buffer.from(`_${origin}\0\x01${key}`, "latin1");

// Literals and short back-references, as snappy writes them.
function snappy(data) {
  const out = varint(data.length);
  let literal = 0;
  const flush = end => {
    for (; literal < end; literal += 60) out.push((Math.min(60, end - literal) - 1) << 2, ...data.subarray(literal, Math.min(end, literal + 60)));
    literal = end;
  };
  for (let i = 0; i < data.length; ) {
    let best = 0;
    let offset = 0;
    for (let j = Math.max(0, i - 2047); j < i; j++) {
      let length = 0;
      while (length < 11 && data[j + length] === data[i + length] && i + length < data.length) length++;
      if (length > best) [best, offset] = [length, i - j];
    }
    if (best < 4) i++;
    else {
      flush(i);
      out.push(1 | ((best - 4) << 2) | ((offset >> 8) << 5), offset & 0xff);
      literal = i += best;
    }
  }
  flush(data.length);
  return Buffer.from(out);
}

function block(rows) {
  let previous = Buffer.alloc(0);
  const parts = rows.map(([key, value]) => {
    let shared = 0;
    while (shared < key.length && key[shared] === previous[shared]) shared++;
    previous = key;
    return Buffer.concat([Buffer.from([...varint(shared), ...varint(key.length - shared), ...varint(value.length)]), key.subarray(shared), value]);
  });
  return Buffer.concat([...parts, Buffer.from([0, 0, 0, 0, 1, 0, 0, 0])]);
}

function table(rows) {
  const data = snappy(block(rows.map(([key, sequence, value]) => [Buffer.concat([key, Buffer.from(new BigUint64Array([(BigInt(sequence) << 8n) | 1n]).buffer)]), value])));
  const index = block([[Buffer.from("~"), Buffer.from([0, ...varint(data.length)])]]);
  const footer = Buffer.alloc(48);
  Buffer.from([0, 0, ...varint(data.length + 5), ...varint(index.length)]).copy(footer);
  return Buffer.concat([data, Buffer.from([1, 0, 0, 0, 0]), index, Buffer.from([0, 0, 0, 0, 0]), footer]);
}

function log(sequence, puts, removals) {
  const batch = Buffer.concat([
    Buffer.from(new BigUint64Array([BigInt(sequence)]).buffer),
    Buffer.from(new Uint32Array([puts.length + removals.length]).buffer),
    ...puts.map(([key, value]) => Buffer.concat([Buffer.from([1]), field(key), field(value)])),
    ...removals.map(key => Buffer.concat([Buffer.from([0]), field(key)])),
  ]);
  const header = Buffer.alloc(7);
  header.writeUInt16LE(batch.length, 4);
  header[6] = 1;
  return Buffer.concat([header, batch]);
}

test("first run carries the regular app's look choices and reads its storage only", async t => {
  const { home, desktop } = await fixture(t);
  const storage = join(home, "orbit-desktop", "Local Storage", "leveldb");
  await mkdir(storage, { recursive: true });
  const app = "http://127.0.0.1:8799";
  const tried = JSON.stringify(["github-dimmed", "astra-dark", "github-dimmed", "astra-dark"]);
  const older = table([
    [stored(app, "omb-rainbow-box"), 6, Buffer.concat([Buffer.from([0]), Buffer.from("theme", "utf16le")])],
    [stored(app, "omb-drafts"), 4, Buffer.from("\x01{}")],
    [stored(app, "omb-shape"), 2, Buffer.from("\x01soft")],
    [stored(app, "omb-skin"), 1, Buffer.from("\x01github-dimmed")],
    [stored(app, "omb-skins-tried"), 3, Buffer.from(`\x01${tried}`)],
    [stored("http://192.168.1.9:8799", "omb-reply-style"), 5, Buffer.from("\x01compact")],
  ]);
  const newer = log(9, [[stored(app, "omb-skin"), Buffer.from("\x01astra-dark")]], [stored(app, "omb-shape")]);
  await writeFile(join(storage, "000005.ldb"), older);
  await writeFile(join(storage, "000007.log"), newer);
  assert.deepEqual(await seedPreview(home, desktop), { "omb-rainbow-box": "theme", "omb-skin": "astra-dark", "omb-skins-tried": tried });
  assert.deepEqual(await readFile(join(storage, "000005.ldb")), older);
  assert.deepEqual(await readFile(join(storage, "000007.log")), newer);
  assert.deepEqual(await seedPreview(home, desktop), {});
});

test("existing Preview data is never overlaid", async t => {
  const { home, desktop, data } = await fixture(t);
  await writeFile(join(data, "bots.json"), "[]");
  await seedPreview(home, desktop);
  assert.deepEqual(await readdir(data), ["bots.json"]);
});
