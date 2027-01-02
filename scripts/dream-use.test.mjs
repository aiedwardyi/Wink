import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createFixtureHome, removeTestData } from "../server/testing/test-home.ts";
import { asOf, loadBytes, replay } from "./dream-use.ts";

const SCRIPT = fileURLToPath(new URL("./dream-use.ts", import.meta.url));
const at = (date, hour = 12) => new Date(`${date}T${String(hour).padStart(2, "0")}:00`).getTime();
const HOUSE = `Always send reports as PDF, never red on a page. A page colour is green, say yes to a print. ${"plain words ".repeat(60)}`.trim();
const DECISIONS = [
  "## 2026-10-20 09:00 | House style | current", `- Picked: ${HOUSE}`, "",
  "## 2026-10-21 08:00 | Reports | current", "- Picked: Send as PDF", "",
  "## 2026-10-21 09:00 | Page colour | replaced by 2026-11-24 09:00", "- Picked: ~~Green~~", "",
  "## 2026-10-21 10:00 | Print it tonight? | current", "- Picked: Yes, print it on plain paper from the big tray by the door and put it on the desk", '- Tweak 2026-11-24 11:00: "two copies"', "",
  "## 2026-11-24 09:00 | Page colour | current", "- Picked: Red", "",
].join("\n");

// every line is small, "print it" is a go-ahead, and a day uses the lines whose words it holds
const answer = (prompt) => {
  const lines = [...prompt.matchAll(/^(\d+)(\*?) [NC] (.*)$/gm)];
  const said = /<day>\n([\s\S]*)\n<\/day>/.exec(prompt)[1];
  const fresh = lines.filter(([, , star]) => star);
  return JSON.stringify({
    used: lines.filter(([, , , text]) => /PDF/.test(text) && /PDF/.test(said)).map(([, n]) => Number(n)), broken: [], replaced: [],
    harm: Object.fromEntries(fresh.map(([, n]) => [n, 1])), once: fresh.filter(([, , , text]) => text.includes("print it")).map(([, n]) => Number(n)), keep: [],
  });
};

let home;
beforeEach(() => {
  home = createFixtureHome("dream-use-");
});
afterEach(() => removeTestData(home));

describe("a past day", () => {
  it("holds only what was written by then, and a choice replaced later still loads", () => {
    const past = asOf(DECISIONS, "2026-11-20");
    expect(past).toContain("| Page colour | current\n- Picked: Green");
    expect(past).not.toMatch(/Picked: Red|two copies/);
  });

  it("weighs the load without the choices on the list", () => {
    const now = at("2026-11-26");
    const [red, reports] = [{ kind: "pick", id: "2026-11-24 09:00", text: "Page colour: Red", why: "small-unused" }, { kind: "pick", id: "2026-10-21 08:00", text: "Reports: Send as PDF", why: "small-unused" }];
    expect(loadBytes(DECISIONS, [red], now) - loadBytes(DECISIONS, [red, reports], now)).toBe("- Reports (10-21): Send as PDF".length + 1);
  });
});

it("replays the nights: a line rests, is needed one day and loads again the next morning", async () => {
  const run = {
    bot: "bot-a", decisions: DECISIONS, routines: () => [], work: home, now: at("2026-11-26"), days: 11, spent: () => 0,
    since: () => at("2026-10-01"), generate: async (prompt) => answer(prompt),
    rows: (_bot, from, to) => {
      const noon = new Date(from).setHours(12);
      return noon < to ? Array.from({ length: 20 }, () => ({ at: noon, who: "user", text: noon === at("2026-11-24") ? "send the PDF" : "hello" })) : [];
    },
  };
  const nights = await replay(run);
  const on = (morning) => nights.find((night) => night.morning === morning).resting.map(({ text }) => text);
  expect(nights.map(({ morning }) => morning)).toEqual(Array.from({ length: 11 }, (_, i) => `2026-11-${16 + i}`));
  expect(on("2026-11-17")).toContain("Reports: Send as PDF");
  expect(on("2026-11-24")).toContain("Reports: Send as PDF");
  expect(on("2026-11-24")).toContain("Page colour: Green");
  expect(nights.at(-2).back.map(({ text }) => text)).toEqual(["Reports: Send as PDF"]);
  expect(on("2026-11-25")).not.toContain("Reports: Send as PDF");
  expect(on("2026-11-25")).not.toContain("Page colour: Green");
  expect(nights[0].after).toBeLessThan(nights[0].before);
});

it("runs on a copy of a folder, writes the list and leaves the copy as it was", () => {
  const folder = join(home, "bot-a");
  mkdirSync(join(folder, "memory"), { recursive: true });
  const memory = "# Memory\n\n- Never post on a Sunday\n";
  writeFileSync(join(folder, "MEMORY.md"), memory);
  const old = new Date(Date.now() - 30 * 86_400_000).toLocaleDateString("sv-SE");
  const decisions = `## ${old} 08:00 | House style | current\n- Picked: ${HOUSE}\n\n## ${old} 09:00 | Print it tonight? | current\n- Picked: Yes, print it on plain paper from the big tray by the door, two copies, and put both on the desk beside the window\n`;
  writeFileSync(join(folder, "memory", "decisions.md"), decisions);
  const db = new DatabaseSync(join(home, "messages.db"));
  db.exec("CREATE TABLE messages (thread_id TEXT, id TEXT, at INTEGER, role TEXT, kind TEXT, text TEXT, json TEXT)");
  const add = db.prepare("INSERT INTO messages VALUES ('one', ?, ?, 'user', 'text', 'hello', '{}')");
  add.run("a", Date.now() - 40 * 86_400_000);
  for (let days = 1; days <= 7; days++) for (let i = 0; i < 20; i++) add.run(`${days} ${i}`, new Date().setDate(new Date().getDate() - days));
  db.close();
  // a stand-in for the model: node runs it in place of the CLI
  const stub = join(home, "stub.cjs");
  writeFileSync(stub, `let p = ""; process.stdin.on("data", (c) => (p += c)).on("end", () => { const answer = ${answer}; console.log(JSON.stringify({ result: answer(p), usage: { input_tokens: 10, output_tokens: 5 } })); });`);
  const out = join(home, "list.json");
  const { VITEST: _vitest, ...env } = process.env;
  const ran = spawnSync(process.execPath, ["--experimental-strip-types", SCRIPT, "--bot", folder, "--thread", "one", "--days", "1", "--db", join(home, "messages.db"), "--out", out, "--memory", home], { encoding: "utf8", env: { ...env, HOME: home, USERPROFILE: home, OMB_DATA_DIR: join(home, "data"), CLAUDE_CLI: stub }, windowsHide: true });
  expect(ran.stderr).not.toMatch(/Error/);
  expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({ rest: [{ kind: "pick", id: `${old} 09:00`, text: "Print it tonight?: Yes, print it on plain paper from the big tray by the door, two copies, and put both on the desk beside the window", why: "go-ahead" }], back: [] });
  expect(ran.stdout).toContain("tokens 105");
  expect(readFileSync(join(folder, "MEMORY.md"), "utf8")).toBe(memory);
  expect(readFileSync(join(folder, "memory", "decisions.md"), "utf8")).toBe(decisions);
  expect(Object.keys(JSON.parse(readFileSync(join(home, "note-use", "bot-a.json"), "utf8")).items)).toContain(`pick:${old} 09:00`);
});
