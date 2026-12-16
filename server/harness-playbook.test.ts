import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { resetPathCacheForTests } from "./env-path.ts";
import { createPlaybookGate, GIT_MISSING_NOTE, harnessPlaybookBody, harnessPlaybookPrompt, loadHarnessPlaybook } from "./harness-playbook.ts";
import { createRevertIndex } from "./revert-index.ts";

describe("harness playbook", () => {
  it("is in the system prompt only when the terminal is shared", () => {
    expect(harnessPlaybookPrompt(true)).toContain("<harness_playbook>");
    expect(loadHarnessPlaybook()).toContain("terminal_spawn");
    expect(harnessPlaybookPrompt(false)).toBe("");
  });

  it("offers model and effort guidance before a worker is chosen", () => {
    const guide = harnessPlaybookBody();
    expect(guide).toContain("Honor explicit user choices");
    expect(guide).toMatch(/Builds and bug fixes .*high effort/);
    expect(guide).toMatch(/Code and security audits .*max effort/);
    expect(guide).toMatch(/Design and UI .*max effort/);
    expect(guide).toContain("Fast work");
    expect(guide).toContain("mechanical edits");
  });

  it("keeps launch details on demand without required card forms", () => {
    expect(harnessPlaybookPrompt(true)).toContain("terminal_playbook");
    expect(harnessPlaybookPrompt(true)).not.toMatch(/## Reports|Match the model/);
    expect(loadHarnessPlaybook()).not.toMatch(/## Cards|Already built|Undo first/);
  });

  it("hands out everything below the on-demand line, so no rule is lost", () => {
    const squash = (text: string) => text.replace(/\s+/g, "");
    const close = "</harness_playbook>";
    const body = harnessPlaybookBody();
    expect(body.startsWith("## Panes")).toBe(true);
    expect(body).not.toContain(close);
    expect(harnessPlaybookBody(`${loadHarnessPlaybook()}\n\n`)).toBe(body);
    expect(squash(`${harnessPlaybookPrompt(true).slice(0, -close.length)}<!-- on demand -->${body}${close}`)).toBe(squash(loadHarnessPlaybook()));
  });

  it("sends a playbook with no on-demand line whole", async () => {
    const whole = "\n<harness_playbook>\nrules\n</harness_playbook>";
    expect(harnessPlaybookPrompt(true, whole)).toBe(whole);
    expect(harnessPlaybookBody(whole)).toBe("");
    expect(await createPlaybookGate("").hold("s1", "claude")).toBeUndefined();
  });

  it("returns the playbook with the first worker launch per session", async () => {
    const gate = createPlaybookGate("BODY", undefined, undefined, () => false);
    const launch = "claude 'Build a page'";
    expect(await gate.hold("s1", launch)).toBeUndefined();
    expect(gate.firstLaunch("s1", "git status")).toBeUndefined();
    expect(gate.firstLaunch("s1", launch)).toBe("BODY");
    expect(gate.firstLaunch("s1", launch)).toBeUndefined();
    expect(gate.firstLaunch("s2", launch)).toBe("BODY");
  });

  it("tells the bot the one line to relay only when git is missing", () => {
    expect(createPlaybookGate("BODY", undefined, undefined, () => false).read("s1")).toBe("BODY");
    expect(createPlaybookGate("BODY", undefined, undefined, () => true).read("s1")).toBe(`BODY\n\n${GIT_MISSING_NOTE}`);
    expect(GIT_MISSING_NOTE).toContain(`"Git isn't installed. Reply 'install git' and I'll install it."`);
    expect(GIT_MISSING_NOTE).toContain("winget install -e --id Git.Git --source winget");
    expect(createPlaybookGate("", undefined, undefined, () => true).read("s1")).toBe("");
  });

  it.runIf(process.platform === "win32")("drops the git note once Git is installed, without a restart", () => {
    const root = mkdtempSync(join(tmpdir(), "wink-git-note-"));
    for (const name of ["PATH", "ProgramFiles", "SystemRoot", "APPDATA", "LOCALAPPDATA"]) vi.stubEnv(name, join(root, name));
    resetPathCacheForTests();
    try {
      const gate = createPlaybookGate("BODY");
      expect(gate.read("s1")).toContain(GIT_MISSING_NOTE);
      mkdirSync(join(root, "ProgramFiles", "Git", "cmd"), { recursive: true });
      writeFileSync(join(root, "ProgramFiles", "Git", "cmd", "git.exe"), "");
      expect(gate.read("s1")).toBe("BODY");
    } finally {
      vi.unstubAllEnvs();
      resetPathCacheForTests();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("recognizes worker launch forms and skips plain shell commands", async () => {
    const gate = createPlaybookGate("BODY", undefined, undefined, () => false);
    for (const command of ["codex --model x 'Do it.'", "$env:CODEX_HOME='Work'; codex", "grok", "muse.cmd -m x", "$env:AGY_CLI_DISABLE_AUTO_UPDATE='1'; agy --model x", "cd app && claude", "& 'C:\\bin\\claude.exe' --model x"]) {
      expect(gate.firstLaunch(command, command), command).toBe("BODY");
    }
    for (const command of ["", "pnpm test", "git status", "node claude-notes.js", "type docs\\codex.md"]) expect(gate.firstLaunch(command, command), command).toBeUndefined();
  });

  it.each(["# Note", "# Repair\n## Purpose\nFix a broken header."])("accepts a short card without required sections", async card => {
    const gate = createPlaybookGate("BODY", () => card);
    gate.read("s1");
    expect(await gate.hold("s1", "codex 'Read TASK.md and do it.'", tmpdir())).toBeUndefined();
  });

  it("is wired ahead of the usage check on the spawn route", () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const route = source.slice(source.indexOf('path === "/api/internal/spawn-usage"'));
    expect(route.indexOf("playbookGate.hold(")).toBeGreaterThan(0);
    expect(route.indexOf("playbookGate.hold(")).toBeLessThan(route.indexOf("accounts.snapshot.length"));
  });

  it("checks worker identity after an app restart and leaves other bots' processes alone", () => {
    const prompt = loadHarnessPlaybook();
    expect(prompt).toContain("Running panes survive an app update or restart.");
    expect(prompt).not.toContain("closes every pane");
    expect(prompt).toContain("Check the job ID and PC before answering or retrying");
    expect(prompt).toContain("close only the ones you can prove it started");
  });

  it("requires fresh evidence before calling a worker still running", () => {
    expect(loadHarnessPlaybook()).toContain("fresh running evidence or a confirmed exit");
  });

  it("stays within its size budget", () => {
    const prompt = loadHarnessPlaybook(undefined, join("D:", "wt"), "win32").replace(/\r\n/g, "\n");
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThanOrEqual(17957);
  });

  it("fills the worktree path from the configured root", () => {
    const prompt = loadHarnessPlaybook(undefined, join("D:", "wt"));
    expect(prompt).toContain(join("D:", "wt", "<name>"));
    expect(prompt).not.toContain("{{WORKTREE}}");
  });

  it("keeps the registration rule mounted and checks execution separately from reports", () => {
    for (const platform of ["win32", "linux"] as const) {
      const full = loadHarnessPlaybook(undefined, undefined, platform);
      const short = harnessPlaybookPrompt(true, full);
      expect(short).toContain("unregistered SSH");
      expect(short).toContain("Missing evidence means unknown");
      expect(full).toContain("An open shell proves no start");
      expect(full).toContain("queued successor");
      expect(full).not.toContain("That line is the guarantee");
    }
  });

  it("routes reports through orbit-msg on Windows and the pane elsewhere", () => {
    const win = loadHarnessPlaybook(undefined, undefined, "win32");
    expect(win).toContain('orbit-msg --report DONE|FAIL|BLOCKED <NICKNAME> --plain "<sentence>" "<text>"');
    expect(win).toContain("For text with quotes or pipes, use `--file`.");
    expect(win).not.toContain("{{REPORTS}}");
    const linux = loadHarnessPlaybook(undefined, undefined, "linux");
    expect(linux).toContain("orbit-msg is not installed on this platform");
    expect(linux).not.toContain("--report");
  });

  it("names no one user's machine or remotes", () => {
    for (const platform of ["win32", "linux"] as const) {
      expect(loadHarnessPlaybook(undefined, join("D:", "wt"), platform)).not.toMatch(/checkpoint|origin|C:\\Users|orbit-wt/);
    }
  });

  it("warns on and skips a missing playbook file", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const file = join("missing", "harness-playbook.md");
    expect(loadHarnessPlaybook(file)).toBe("");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(file));
    warn.mockRestore();
  });
});

describe("revert look-first hold", () => {

  const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
  const commit = (sha: string, when: string, subject: string, body: string, files: string[]) => `\x1e${sha.padEnd(40, "0")}\x1f${at(when)}\x1f${subject}\x1f${body}\x1f\n\n${files.join("\n")}\n`;
  // #1595 reverted #1587 55 min after it merged; verify-cast.mjs has 4 commits, server/index.ts many
  const BLUR_LOG = [
    commit("aaaaaaa11", "2026-11-20T09:00:00Z", "fix: send button (#1990)", "", ["server/index.ts"]),
    commit("6cf938e74", "2026-11-14T10:56:00Z", "revert: Live Verify load wait fails healthy animated pages (#1595)", "* revert: Live Verify load wait fails healthy animated pages\n\nReverts #1587 (7500e57b0). A small page with an endless rotate animation was reported as crashed.", ["electron/verify-cast.mjs", "server/index.ts"]),
    commit("7500e57b0", "2026-11-14T10:01:00Z", "fix: Live Verify checks a slow page once it has loaded, sharp, with cursors only on checked things (#1587)", "", ["electron/verify-cast.mjs", "server/index.ts"]),
    commit("6cb0f2f52", "2026-10-30T10:00:00Z", "fix: pace live verify replays and keep the page in view (#1157)", "", ["electron/verify-cast.mjs"]),
    commit("d48164e11", "2026-10-01T10:00:00Z", "feat: watch done-checks live or as a replay (#1098)", "", ["electron/verify-cast.mjs", "src/components/VerifyWatch.tsx"]),
    ...Array.from({ length: 12 }, (_, index) => commit(`bbbbbbb${index}`, "2026-11-10T10:00:00Z", `fix: chat ${index} (#${1700 + index})`, "", ["server/index.ts"])),
  ].join("");
  const NOW = Date.parse("2026-11-24T04:00:00Z");
  // VERIFY-SHARP as launched on 11-24: both sections filled, nothing about #1595 or #1587
  const VERIFY_SHARP = `# VERIFY-SHARP | Opus 5.5 | high | FRESH

## Purpose
Edward (11-24), with 2 screenshots of the Check tab (Live Verify) on a real site: "hey look i got to see the live verify on a real site! but one thing its super low quality except the mouse pointers!" The page picture is blurry, the pointers (drawn by the app) are sharp. Make the page picture sharp at the size it is shown, including the maximized pane on a 2491 px wide screen.
Likely cause (read, not proven): electron/verify-cast.mjs:20 starts the screencast with \`quality: 60\` and \`maxWidth: 640\` for the 1280 px desktop page (phone: maxHeight 800), so frames are half size and get stretched up to ~1800 px.

## Acceptance
- Fix: frames are captured big enough for the largest size the pane shows them at.

## Already built
- built.md:344 Live Verify line: "draws the replay sharp at the screen's own pixels" (canvas side already DPR-aware; this card is the source frame size). Files: electron/verify-cast.mjs, electron/verify-protocol.mjs:61-62 (tile sizes), src/components/VerifyWatch.tsx, src/lib/verify-watch-show.ts, server/verify-replay.test.ts.
- open PRs: none related (searched: verify, screencast, Check, Live Verify); #1950 Live Verify checks a worker's DONE (different part).

## Undo first
- no earlier change caused this (searched: verify-cast maxWidth 640 quality 60); the frame size dates from the screencast's first version.

## Report
Last command: orbit-msg --report DONE|FAIL|BLOCKED VERIFY-SHARP "PR <n>"
`;
  const LOOK_FIRST = VERIFY_SHARP.replace("## Undo first", "- Look-first: #1595 reverted #1587 (load wait broke animated pages); this card only sizes frames, no load wait.\n\n## Undo first");
  const HOT = "# HOT | Opus 5.5 | high | FRESH\n## Purpose\nAdd a row to server/index.ts.\n## Already built\n- none found (searched: row)\n";
  const launch = (name: string) => `claude --model claude-opus-5-5 --effort high 'Read C:\\cards\\${name}.md and do it.'`;

  async function setup(enforce: boolean, repo = true) {
    const dir = mkdtempSync(join(tmpdir(), "revert-hold-"));
    if (repo) {
      mkdirSync(join(dir, ".git"));
      writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    }
    const git = vi.fn(async () => BLUR_LOG);
    const index = createRevertIndex({ git, now: () => NOW });
    await index.refresh(dir);
    const rows: unknown[] = [];
    const cards = new Map([[String.raw`C:\cards\VERIFY-SHARP.md`, VERIFY_SHARP], [String.raw`C:\cards\LOOK.md`, LOOK_FIRST], [String.raw`C:\cards\HOT.md`, HOT]]);
    const gate = createPlaybookGate("BODY", (path) => cards.get(path), { reverts: index, wouldHold: (row) => rows.push(row), enforce });
    gate.read("s1");
    return { dir, gate, rows, git };
  }

  it("holds the blur card on the revert of the fix it builds again", async () => {
    const { dir, gate, rows } = await setup(true);
    const held = await gate.hold("s1", launch("VERIFY-SHARP"), dir);
    expect(held).toContain("Held (look first): C:\\cards\\VERIFY-SHARP.md names electron/verify-cast.mjs, which revert #1595 (11-14) changed; it undid #1587 \"fix: Live Verify checks a slow page");
    expect(held).toContain('add a "Look-first:" line');
    expect(rows).toEqual([expect.objectContaining({ card: String.raw`C:\cards\VERIFY-SHARP.md`, file: "electron/verify-cast.mjs", revert: expect.objectContaining({ pr: 1595 }), undid: expect.objectContaining({ prs: [1587] }) })]);
  });

  it("passes a card whose Look-first line names the revert", async () => {
    const { dir, gate, rows } = await setup(true);
    expect(await gate.hold("s1", launch("LOOK"), dir)).toBeUndefined();
    expect(rows).toEqual([]);
  });

  it("passes a card naming only a hot file", async () => {
    const { dir, gate, rows } = await setup(true);
    expect(await gate.hold("s1", launch("HOT"), dir)).toBeUndefined();
    expect(rows).toEqual([]);
  });

  it("passes a launch whose cwd is not a repo, with no git call", async () => {
    const { dir, gate, rows, git } = await setup(true, false);
    expect(await gate.hold("s1", launch("VERIFY-SHARP"), dir)).toBeUndefined();
    expect(await gate.hold("s1", launch("VERIFY-SHARP"))).toBeUndefined();
    expect(rows).toEqual([]);
    expect(git).not.toHaveBeenCalled();
  });

  it("only logs the would-hold while holds are off", async () => {
    const { dir, gate, rows } = await setup(false);
    expect(await gate.hold("s1", launch("VERIFY-SHARP"), dir)).toBeUndefined();
    expect(rows).toHaveLength(1);
  });

});
