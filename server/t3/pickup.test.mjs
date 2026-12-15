import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createPickup } from "./pickup.mjs";

const encode = data => Buffer.from(JSON.stringify(data)).toString("base64url");

function fixture(t, extra) {
  const cwd = mkdtempSync(join(tmpdir(), "pickup-"));
  const bot = { cwd, id: "bot", name: "Bot", threadId: "chat" };
  let rule = "standing rule", calls = 0;
  const options = { lookup: () => bot, context: () => rule, owner: () => ({ botId: bot.id, threadId: bot.threadId }), ...extra };
  let pickup, stdout, response;
  const lines = [];
  const pending = new Map();
  function open(inputs = pending) {
    pickup?.close();
    pickup = createPickup(cwd, options, inputs);
    stdout = new PassThrough();
    const stdin = new PassThrough();
    createInterface({ input: stdin }).on("line", line => lines.push(line));
    stdin.on("data", line => { response = JSON.parse(line).instructions; });
    pickup.attach({ stdin, stdout });
  }
  open();
  t.after(() => { pickup.close(); rmSync(cwd, { recursive: true, force: true }); });
  return {
    open, lines, calls: () => calls, change(value) { rule = value; },
    prepare(text = "hello", task = () => "\nprivate note " + ++calls) {
      return pickup.prepareTurn(bot, text, undefined, false, " context", task).text.slice(6, 42);
    },
    read: (id, session) => pickup.resolve(id, session),
    end: ok => pickup.ended("chat", ok),
    begin(session, replaces) {
      stdout.write("wink:pickup:" + randomUUID() + ":brief:" + encode([session, "owner", true, replaces]) + "\n");
      return response;
    },
    compact(session) { stdout.write("wink:told:" + encode({ conversation: session }) + "\n"); },
  };
}

test("a held message keeps its own pickup after reopening with another message of equal length", t => {
  const f = fixture(t);
  const old = f.prepare("older");
  f.open(new Map());
  const next = f.prepare("later", () => "private instruction");
  assert.notEqual(old, next);
  assert.doesNotMatch(f.read(old, "a"), /private instruction/);
  f.end(true);
  assert.match(f.read(next, "a"), /private instruction/);
});

test("a session gets its newest earlier plans once, and again only after its chat was shortened", t => {
  const rows = Array.from({ length: 40 }, (_, i) => [
    { id: "plan" + i, role: "bot", kind: "text", text: "Plan " + i + ": " + "one more step. ".repeat(60) },
    { id: "yes" + i, role: "user", kind: "text", text: "go ahead" },
  ]).flat();
  const f = fixture(t, { record: { store: { activePath: () => rows } } });
  const first = f.read(f.prepare(), "a");
  assert.match(first, /Plan 39:/);
  assert.doesNotMatch(first, /Plan 0:/);
  assert.ok(first.length < 14_000, "the plans took " + first.length + " characters");
  assert.ok(first.indexOf("Plan 38:") < first.indexOf("Plan 39:"));
  f.end(true);
  const next = f.read(f.prepare(), "a");
  assert.doesNotMatch(next, /Plan \d/);
  assert.ok(next.length < 200, "an ordinary message carried " + next.length + " characters");
  f.end(true);
  f.compact("a");
  assert.match(f.read(f.prepare(), "a"), /Plan 39:/);
});

test("standing text with Unicode separators crosses the provider pipe as a single line", t => {
  const f = fixture(t);
  const text = "one\u2028two\u2029three";
  f.change(text);
  assert.ok(f.begin("a", false).endsWith(text));
  assert.equal(f.lines.length, 1);
  assert.ok(JSON.parse(f.lines[0]).instructions.endsWith(text));
});

for (const mode of ["fresh", "compacted", "same"]) {
  test("retry keeps its notes and sends the right brief in a " + mode + " session", t => {
    const f = fixture(t);
    assert.match(f.read(f.prepare(), "a"), /standing rule/);
    f.end(true);
    const id = f.prepare();
    const failed = f.read(id, "a");
    assert.doesNotMatch(failed, /standing rule/);
    f.end(false);
    f.open();
    const session = mode === "fresh" ? "b" : "a";
    if (mode === "compacted") f.compact(session);
    const retry = f.read(id, session);
    if (mode === "same") assert.equal(retry, failed);
    else assert.match(retry, /standing rule/);
    assert.match(retry, /context\nprivate note 2/);
    assert.equal(f.read(id, session), retry);
    assert.equal(f.calls(), 2);
    f.end(true);
    assert.doesNotMatch(f.read(f.prepare(), session), /standing rule/);
  });
}

for (const replaces of [true, false]) {
  test("a new system channel supplies the retry brief once (replace " + replaces + ")", t => {
    const f = fixture(t);
    const id = f.prepare();
    assert.match(f.read(id, "a"), /standing rule/);
    f.end(false);
    f.open();
    f.change("updated rule");
    assert.match(f.begin("b", replaces), /updated rule/);
    const retry = f.read(id, "b");
    assert.doesNotMatch(retry, /standing rule|updated rule/);
    assert.match(retry, /private note 1/);
    f.end(true);
    assert.doesNotMatch(f.read(f.prepare(), "b"), /updated rule/);
  });
}
