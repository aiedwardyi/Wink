import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { createMemoryHealthCheck } from "./memory-health.ts";
import { createMemoryLookup } from "./memory-lookup.ts";
import { ensureWorkspace, memoryHealth, workspaceDir } from "./workspace.ts";

// MEMFIX-REPLAY: the 11-28 claim slip as synthetic files, no model.
const NOW = new Date(2026, 10, 28, 14).getTime();
const S1 = { sessionId: "s1" };
const HEAD = [
  "# Memory",
  "- Owner prefers short replies, bullets over paragraphs.",
  "- memory/eval-baseline.md: read before any eval or benchmark talk.",
  "- memory/launch-notes.md: read before launch posts.",
];
const CLAIM = "- PROOF PAGE: public eval page exists, never rebuild it.";
const FIXED = "- PROOF PAGE: public eval page never went up; speed board not started (checked the release list 11-28).";
const BASELINE = ["# Eval baseline", "- Baseline run 11-20: 62% on the replay set.", "- Public eval page exists for the speed board; link it in posts.", ""].join("\n");
const LAUNCH = ["# Launch notes", "- Launch posts go out Tuesday mornings.", "- Keep screenshots under 2 MB.", ""].join("\n");

let bots = 0;
function bot(memory: string[], side: Record<string, string> = {}) {
  const botId = `memfix-${++bots}`;
  ensureWorkspace(botId);
  writeMemory(botId, memory);
  for (const [name, text] of Object.entries({ "eval-baseline.md": BASELINE, "launch-notes.md": LAUNCH, ...side })) {
    mkdirSync(join(workspaceDir(botId), "memory", name, ".."), { recursive: true });
    writeFileSync(join(workspaceDir(botId), "memory", name), text);
  }
  rmSync(join(DATA_DIR, "lookup-bots.json"), { force: true });
  const lookup = createMemoryLookup({ dataDir: DATA_DIR, notesPath: () => undefined, now: () => NOW });
  const check = createMemoryHealthCheck({
    health: memoryHealth,
    dropped: () => undefined,
    copies: (id, replaced) => lookup.copies(id, replaced),
    now: () => NOW,
  });
  return { botId, lookup, check };
}

function writeMemory(botId: string, lines: string[]) {
  writeFileSync(join(workspaceDir(botId), "MEMORY.md"), `${lines.join("\n")}\n`);
}

function hashes(botId: string) {
  const out = new Map<string, string>();
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path, `${prefix}${entry.name}/`);
      else out.set(`${prefix}${entry.name}`, createHash("sha256").update(readFileSync(path)).digest("hex"));
    }
  };
  walk(workspaceDir(botId), "");
  return out;
}

// every check reads only: each file is byte-equal before and after
async function checked<T>(botId: string, run: () => T | Promise<T>): Promise<T> {
  const before = hashes(botId);
  const result = await run();
  expect(hashes(botId)).toEqual(before);
  return result;
}

async function turn(fixture: ReturnType<typeof bot>, write?: string[]) {
  const { botId, lookup, check } = fixture;
  const notice = await checked(botId, () => check.take(botId, "t1", S1));
  if (write) writeMemory(botId, write);
  await checked(botId, async () => {
    void lookup.settled(botId, "t1", S1);
    await check.settled(botId, "t1", S1);
  });
  return notice;
}

async function booted(fixture: ReturnType<typeof bot>) {
  await fixture.lookup.refresh(fixture.botId);
  await checked(fixture.botId, () => fixture.check.refresh(fixture.botId));
  return fixture;
}

describe("MEMFIX-REPLAY", () => {
  it("names a bare claim saved this turn on the next turn", async () => {
    const fixture = await booted(bot(HEAD));
    expect(await turn(fixture, [...HEAD, CLAIM])).toBe("");
    const notice = await turn(fixture);
    expect(notice).toContain("MEMORY.md:5");
    expect(notice).toContain("public eval page exists");
    expect(notice).toContain("unchecked");
  });

  it("still shows a second flag in the same session", async () => {
    const fixture = await booted(bot(HEAD));
    await turn(fixture, [...HEAD, CLAIM]);
    expect(await turn(fixture)).toContain("MEMORY.md:5");
    expect(await turn(fixture, [...HEAD, CLAIM, "- Docs site is live now."])).toBe("");
    const second = await turn(fixture);
    expect(second).toContain("MEMORY.md:6");
    expect(second).toContain("Docs site is live now");
    expect(await turn(fixture)).toBe("");
  });

  it("keeps the existing parts on their once-per-session pace", async () => {
    const fixture = await booted(bot(HEAD, { "loose.md": "- A side file no line names.\n" }));
    expect(await turn(fixture)).toContain("memory/loose.md has no pointer line");
    const next = await turn(fixture, [...HEAD, CLAIM]);
    expect(next).toBe("");
    const flagged = await turn(fixture);
    expect(flagged).toContain("MEMORY.md:5");
    expect(flagged).not.toContain("memory/loose.md");
  });

  it("names the reworded side-file copy with file:line once the claim line is replaced", async () => {
    const fixture = await booted(bot([...HEAD, CLAIM]));
    expect(await turn(fixture)).toContain("MEMORY.md:5");
    await turn(fixture, [...HEAD, FIXED]);
    const notice = await turn(fixture);
    expect(notice).toContain("memory/eval-baseline.md:3");
    expect(notice).toContain("never delete it");
    expect(notice).not.toContain("MEMORY.md:5");
  });

  it("drops the copy part once the side file is fixed", async () => {
    const fixture = await booted(bot([...HEAD, CLAIM]));
    await turn(fixture, [...HEAD, FIXED]);
    expect(await turn(fixture)).toContain("memory/eval-baseline.md:3");
    writeFileSync(join(workspaceDir(fixture.botId), "memory", "eval-baseline.md"), BASELINE.replace("Public eval page exists for the speed board", "Public eval page never went up (old note, 11-28)"));
    await turn(fixture);
    expect(await turn(fixture, undefined)).not.toContain("eval-baseline.md");
  });

  const LOOKALIKES = [
    "- Check the live app before replying.",
    "- Test it live on the phone before calling a build done.",
    "- API keys live in the host's env vars.",
    "- Client has built 35+ small businesses.",
    "- Built by a contractor team in 2019.",
    "## WHERE THINGS LIVE",
    "- WHAT IS PUBLIC: the changelog and the docs (https://docs.example.dev).",
    "- Release history: see built.md before a changelog.",
    "- Live video calls are fine for standups.",
    "- Status page is live at https://status.example.dev (checked 11-20).",
    "- Speed board draft exists at evals/speed-board/index.html.",
    "- User says the beta page is live; unchecked.",
    "- Retry fix is merged (PR #2296).",
    "- Fix shipped in 5b046c0.",
    "- Desktop 1.0.310 is released.",
    "- Spike exists on branch spike/recall-cache.",
    "- Lookup switch exists as config lookup.enabled.",
    "- Public page is not live yet.",
    "- Never say the page exists before opening it.",
    "- Before claiming a page is live, open its link.",
    "- Quote from the owner: \"the page is up\" (asked, not checked).",
  ];

  it("flags none of the lookalike lines", async () => {
    const fixture = await booted(bot([...HEAD, ...LOOKALIKES]));
    expect(await turn(fixture)).toBe("");
  });

  it("names no copies for a trim, a Dreaming move, a removed line or a reorder", async () => {
    const long = "- PROOF PAGE: public eval page exists, built from the 11-20 baseline run, hosted on the docs site, never rebuild it.";
    const trims = await booted(bot([...HEAD, long]));
    writeFileSync(join(workspaceDir(trims.botId), "memory", "proof-page.md"), `# Proof page\n${long}\n`);
    await turn(trims, [...HEAD, "- PROOF PAGE: details in memory/proof-page.md, read before any proof post."]);
    expect(await turn(trims)).not.toMatch(/may still say|still says/);

    const dreamed = await booted(bot([...HEAD, CLAIM]));
    writeFileSync(join(workspaceDir(dreamed.botId), "memory", "dreamed.md"), `# Dreamed\n${CLAIM}\n`);
    await turn(dreamed, HEAD);
    expect(await turn(dreamed)).not.toContain("eval-baseline.md");

    const removed = await booted(bot([...HEAD, CLAIM]));
    await turn(removed, HEAD);
    expect(await turn(removed)).not.toContain("eval-baseline.md");

    const moved = await booted(bot([...HEAD, CLAIM]));
    await turn(moved, [HEAD[0]!, CLAIM, ...HEAD.slice(1)]);
    expect(await turn(moved)).not.toContain("eval-baseline.md");
  });

  it("never names a backup, an archive or the Dreaming file as a copy", async () => {
    const history = {
      "eval-baseline.md": "# Eval baseline\n- Baseline run 11-20: 62% on the replay set.\n",
      "MEMORY-pre-trim-2026-11-27.md": `${[...HEAD, CLAIM].join("\n")}\n`,
      "archive-stale.md": `# Archive\n- Public eval page exists for the speed board; link it in posts.\n`,
      "dreamed.md": `# Dreamed\n- Public eval page exists for the speed board, never rebuild it.\n`,
      "pre-drift-fix-2026-11-17/MEMORY.md": `${CLAIM}\n`,
    };
    const fixture = await booted(bot([...HEAD, CLAIM], history));
    await turn(fixture, [...HEAD, FIXED]);
    expect(await turn(fixture)).toBe("");
  });

  it("wires the copy search into the server's memory check", () => {
    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const line = index.split("\n").find((text) => text.startsWith("const memoryHealthCheck = createMemoryHealthCheck("));
    expect(line).toContain("copies: (botId, replaced) => memoryLookup.copies(botId, replaced)");
  });
});
