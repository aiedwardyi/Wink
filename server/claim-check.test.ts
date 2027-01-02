import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { CLAIM_LOG, checkClaims, claimLogIdle, logReplyClaims } from "./claim-check.ts";
import type { Message } from "./store.ts";

let n = 0;
const tool = (name: string, input = "", output: string[] = [], ok = true): Message => ({ id: `t${++n}`, role: "bot", kind: "activity", at: n, tool: { name, ok, detail: { input, output } } });
const unbacked = (text: string, rows: Message[] = [], options = {}) => checkClaims(text, rows, options).filter((claim) => !claim.backed).map((claim) => claim.kind);
const encoded = (command: string) => Buffer.from(command, "utf16le").toString("base64");
const FENCE = "```";

describe("claim check", () => {
  it("flags an app's live state on another PC that no tool looked at, and backs it once ssh did", () => {
    const said = "When you're at Work: quit ChatGPT from the system tray. It hides there instead of closing, and it's blocking a test there.";
    expect(unbacked(said, [tool("Bash", "cat GATE-COLD-CLOCK3B.md")])).toEqual(["errand", "state"]);
    expect(unbacked(said, [tool("Bash", "ssh work \"powershell -NoProfile -Command Get-Process ChatGPT\"", ["   1204      88   154320   201112   12.50   9876   1 ChatGPT"])])).toEqual([]);
    expect(unbacked(said, [tool("Bash", `ssh work powershell -EncodedCommand ${encoded("Get-Process ChatGPT")}`, ["   1204      88   154320   201112   12.50   9876   1 ChatGPT"])])).toEqual([]);
  });

  it("never counts the bot's own notes or a spawned helper's card as a look", () => {
    const said = "ChatGPT is still open on Work.";
    expect(unbacked(said, [tool("Read", "C:\\Users\\me\\.orbit\\workspaces\\b1\\memory\\brief.md", ["ChatGPT on work: open"])])).toEqual(["state"]);
    expect(unbacked(said, [tool("mcp__terminal__terminal_spawn", "check ChatGPT on work")])).toEqual(["state"]);
  });

  it("flags memory amounts and judgment words with no measure this reply", () => {
    expect(unbacked("Opus joins at 11:20 once your PC has memory free.")).toEqual(["amount"]);
    expect(unbacked("I held off because your Home PC was low on memory.")).toEqual(["amount"]);
    expect(unbacked("Home has 6.5 GB free.", [tool("PowerShell", "(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory", ["6.5 GB free"])])).toEqual([]);
    expect(unbacked("Home had 7.7 GB free at 13:34, so it can start.")).toEqual([]);
  });

  it("backs an amount or a feature only with what its read or run printed back", () => {
    const marks = (said: string, row: Message) => checkClaims(said, [row]).map(({ backed, unknown }) => [backed, unknown]);
    const free = "Home has 6.5 GB free.", fixed = "Live Verify blank pictures: Fixed.";
    expect(marks(free, tool("Bash", "echo FreePhysicalMemory"))).toEqual([[false, "silent"]]);
    expect(marks(free, tool("Bash", "echo 'FreePhysicalMemory: Home has 6.5 GB free'", ["FreePhysicalMemory: Home has 6.5 GB free"]))).toEqual([[false, "silent"]]);
    expect(marks(fixed, tool("Bash", 'echo "vitest live-verify"'))).toEqual([[false, "silent"]]);
    expect(marks(free, tool("PowerShell", "(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory", ["6815744"]))).toEqual([[true, undefined]]);
    expect(marks(fixed, tool("Bash", "npx vitest run src/lib/live-verify.test.ts", ["Tests  3 passed (3)"]))).toEqual([[true, undefined]]);
  });

  it("backs a state only with a read that shows that state, and never with one that shows the opposite", () => {
    const listed = tool("Bash", 'ssh work "powershell Get-Process ChatGPT"', ["   1204      88   154320   201112   12.50   9876   1 ChatGPT"]);
    const gone = tool("Bash", 'ssh work "powershell Get-Process ChatGPT"', ['Get-Process : Cannot find a process with the name "ChatGPT"']);
    const service = tool("PowerShell", "Get-Service com.docker.service", ["Stopped  com.docker.service  Docker Desktop Service"]);
    expect(unbacked("ChatGPT is open on Work.", [listed])).toEqual([]);
    expect(unbacked("ChatGPT is closed on Work.", [listed])).toEqual(["state"]);
    expect(unbacked("ChatGPT isn't running on Work.", [listed])).toEqual(["state"]);
    expect(unbacked("ChatGPT is closed on Work.", [gone])).toEqual([]);
    expect(unbacked("ChatGPT is open on Work.", [gone])).toEqual(["state"]);
    expect(unbacked("Docker is stopped.", [service])).toEqual([]);
    expect(unbacked("Docker is running.", [service])).toEqual(["state"]);
    // a state word about something else, or both ways at once, asks nothing of the read
    expect(unbacked("The window is closed, and two ChatGPT processes are still running on Work.", [listed])).toEqual([]);
    expect(unbacked("So Home isn't set up on example.dev yet.", [tool("Bash", "curl -s https://example.dev/ | head -3", ["<title>Example</title>"])])).toEqual([]);
    expect(unbacked("1.0.315 refuses them now that the helper is closed.", [tool("Bash", "git grep -n AUTH v1.0.315 -- server", ["v1.0.315:server/mailbox.ts:12: AUTH"])])).toEqual([]);
  });

  it("reads one- and two-digit PR numbers, never a build number, a time or a year", () => {
    expect(unbacked("PR #42 is merged.")).toEqual(["state"]);
    expect(unbacked("PR 7 is merged.")).toEqual(["state"]);
    expect(unbacked("PR #42 is merged.", [tool("Bash", "gh pr view 42 --json state", ['{"state":"MERGED"}'])])).toEqual([]);
    expect(unbacked("PR #42 is merged.", [tool("Bash", "gh pr view 420 --json state", ['{"state":"MERGED"}'])])).toEqual(["state"]);
    for (const said of ["Build #4.2 is released.", "The #12:30 run is live.", "It shipped in 2024 and is live.", "The server is up on port 8787."]) {
      expect(checkClaims(said, []).flatMap(({ targets }) => targets.filter((target) => target.startsWith("#")))).toEqual([]);
    }
  });

  it("flags a named feature called fixed when nothing this reply touched it", () => {
    const said = "| Your ask | Status |\n|---|---|\n| Live Verify blank pictures (SOM's page) | Fixed, not pushed |";
    expect(unbacked(said)).toEqual(["state"]);
    expect(unbacked(said, [tool("Bash", "npx vitest run src/lib/live-verify.test.ts", ["blank pictures: 3 passed"])])).toEqual([]);
  });

  it("lets a fixed fact lean on an earlier tool row, a changeable one only on this reply's", () => {
    const before = () => [tool("Bash", "gh pr merge 2437 --squash", ["Merged #2437"])];
    expect(unbacked("PR #2437 is merged.", [], { before })).toEqual([]);
    expect(unbacked("PR #2437 is merged.")).toEqual(["state"]);
    expect(unbacked("PR #2437 is still running its checks.", [], { before })).toEqual(["state"]);
  });

  it("flags all-works copy handed to someone else, even after real tests", () => {
    const said = `Yes, it's done and you can tell your dad.\n\n${FENCE}\n아버지, 기사 쓰기, 사진, 발행까지 실제로 테스트해 봤고 다 잘 돼요.\n${FENCE}`;
    expect(unbacked(said, [tool("Bash", "node publish-walk.cjs", ["published"])])).toEqual(["others", "others"]);
    expect(unbacked("사이트, 기사 페이지, 사진: 모두 정상", [], { room: true })).toEqual(["others"]);
    expect(unbacked("로그인 서버와 DB 둘 다 정상 응답해요", [], { room: true })).toEqual([]);
  });

  it("flags steps on a site others act on when only its docs were read", () => {
    const said = "1. 남부 크롬 프로필에서 railway.com/account/tokens 열기";
    const docs = tool("mcp__agents__web_read", JSON.stringify({ url: "https://docs.railway.com/integrations/api" }));
    expect(unbacked(said, [docs], { room: true })).toEqual(["errand"]);
    expect(unbacked(said, [tool("mcp__agents__web_read", JSON.stringify({ url: "https://railway.com/account/tokens" }), ["Account Tokens: create a token for this account"])], { room: true })).toEqual([]);
    expect(unbacked(said, [docs])).toEqual([]);
  });

  it("leaves a sent file, a greeting, a question, a hedge and a plan alone", () => {
    for (const said of [
      "Here's the file: [report.pdf](C:\\Users\\me\\Desktop\\report.pdf)",
      "Sent it. It's in your Downloads folder.",
      "Hi! How can I help today?",
      "안녕하세요! 무엇을 도와드릴까요?",
      "Is ChatGPT still open on Work?",
      "Last I heard (Evals, 01:50), ChatGPT was open on Work; I haven't checked since.",
      "I'll check whether ChatGPT is open on Work once you're back.",
    ]) expect(checkClaims(said, [])).toEqual([]);
  });

  it("backs a claim only with a successful read of the same target, property and PC", () => {
    const work = "ChatGPT is still open on Work.";
    expect(unbacked(work, [tool("Bash", "ssh work \"powershell Get-Process ChatGPT\"", ["ssh: connect to host work port 22: Connection refused"])])).toEqual(["state"]);
    expect(unbacked(work, [tool("Bash", "ssh work \"powershell Get-Process ChatGPT\"", [], false)])).toEqual(["state"]);
    expect(unbacked(work, [tool("Bash", "ssh work \"powershell Get-Process ChatGPT\"", ["Get-Process : Cannot find a process with the name \"ChatGPT\""])])).toEqual(["state"]);
    expect(unbacked("PR #2437 is merged.", [tool("Bash", "gh pr view 2437 --json state", ['{"state":"OPEN"}'])])).toEqual(["state"]);
    expect(unbacked("PR #2437 is merged.", [], { before: () => [tool("Bash", "gh pr view 2437 --json state", ['{"state":"OPEN"}'])] })).toEqual(["state"]);
    expect(unbacked("PR #2437 is merged.", [tool("Bash", "gh pr view 2437 --json state", ['{"state":"MERGED"}'])])).toEqual([]);
    const home = "I held off because your Home PC was low on memory.";
    expect(unbacked(home, [tool("Bash", "ssh work \"powershell Get-PSDrive C\"", ["C 120.5 GB free"])])).toEqual(["amount"]);
    expect(unbacked(home, [tool("PowerShell", "Get-PSDrive C", ["C 120.5 GB free"])])).toEqual(["amount"]);
    expect(unbacked(home, [tool("PowerShell", "(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory", ["6291456"])])).toEqual([]);
    const fixed = "| Your ask | Status |\n|---|---|\n| Live Verify blank pictures (SOM's page) | Fixed, not pushed |";
    expect(unbacked(fixed, [tool("Bash", "sed -n 1,20p notes.md", ["the page loads"])])).toEqual(["state"]);
    expect(unbacked(fixed, [tool("Bash", "gh pr list --json title", ["fix: Live Verify blank pictures"])])).toEqual(["state"]);
  });

  it("backs a claim only with what a row read back, never with the bot's own words written or printed", () => {
    const merged = "PR #294 is merged.", live = "getwink.dev is live.";
    const marks = (said: string, row: Message, before = false) => checkClaims(said, before ? [] : [row], { before: () => [row] }).map(({ backed, unknown }) => [backed, unknown]);
    for (const [said, row] of [[merged, tool("Bash", "printf '- 12-01 | PR #294 merged by squash' >> log.md")], [merged, tool("Bash", "python -c \"open('n.md','a').write('PR #294 merged')\"")], [live, tool("Bash", "cd site; echo 'getwink.dev is live'", ["getwink.dev is live"])]] as const) {
      expect([...marks(said, row), ...marks(said, row, true)]).toEqual([[false, "silent"], [false, undefined]]);
    }
    expect(marks(merged, tool("Bash", 'git commit -m "PR #294 merged"', ["[main abc1234] PR #294 merged"]))).toEqual([[false, undefined]]);
    for (const [said, input, output] of [
      [live, "curl -s https://getwink.dev | grep -o '<title>.*</title>'", "<title>Wink</title>"],
      [merged, 'echo "$(gh pr view 294 --json state -q .state)"', "MERGED"],
      [merged, "gh pr view 294 --json state | tee pr.json", '{"state":"MERGED"}'],
      [merged, "gh pr list --state merged --json number,state,url --jq '.[] | select(.number >= 294)'", '{"number":294,"state":"MERGED","url":"https://github.com/o/r/pull/294"}'],
      [merged, "Select-String -Path CHANGELOG.md -Pattern '#294'", "CHANGELOG.md:12: #294 merged"],
    ]) expect(unbacked(said, [tool("Bash", input, [output])])).toEqual([]);
  });

  it("reads a chat's history once a reply, only its recent rows, and never a chat that is not loaded", () => {
    const filler = Array.from({ length: 350_000 }, (_, i) => tool("Bash", "git status --short " + i, ["M server/index.ts"]));
    let calls = 0;
    const start = performance.now();
    const claims = checkClaims("PR #99999 is merged.\nPR #99998 is merged.\nPR #99997 is merged.", [], { before: () => { calls++; return filler; } });
    expect(performance.now() - start).toBeLessThan(20);
    expect(calls).toBe(1);
    expect(claims.map(({ backed }) => backed)).toEqual([false, false, false]);
    const merge = tool("Bash", "gh pr merge 2437 --squash", ["Merged #2437"]);
    expect(unbacked("PR #2437 is merged.", [], { before: () => [merge, ...filler.slice(0, 1999)] })).toEqual([]);
    expect(unbacked("PR #2437 is merged.", [], { before: () => [merge, ...filler.slice(0, 2000)] })).toEqual(["state"]);
    expect(unbacked("PR #2437 is merged.", [], { before: () => [{ ...merge, at: 0 }, { ...filler[0], at: 8 * 24 * 60 * 60 * 1000 }] })).toEqual(["state"]);
    expect(checkClaims("PR #2437 is merged.", [], { before: () => undefined })).toEqual([expect.objectContaining({ backed: false, unknown: "cold" })]);
    expect(checkClaims("PR #2437 is merged.", [], { before: () => [] })[0].unknown).toBeUndefined();
  });

  it("flags an absence a stale or case-bound search cannot back, and backs one a case-blind search of shipped code does", () => {
    const said = 'I don\'t know. I searched the Wink code in Desktop\\Orbit for "Inkwell" and found no theme with that name, so I can\'t compare it to Precision.';
    expect(unbacked(said)).toEqual(["absence"]);
    expect(unbacked(said, [tool("Grep", JSON.stringify({ pattern: "Inkwell", path: "C:\\Users\\me\\Desktop\\Orbit", "-i": true }))])).toEqual(["absence"]);
    expect(unbacked(said, [tool("Bash", "git -C /c/Users/me/Desktop/Orbit grep Inkwell checkpoint/review-base -- src")])).toEqual(["absence"]);
    expect(unbacked(said, [tool("Bash", "git -C /c/Users/me/Desktop/Orbit grep -i inkwell checkpoint/review-base -- src", ["checkpoint/review-base:src/skins/fresh-dark.css:/* Inkwell */"])])).toEqual([]);
    expect(unbacked("There's no file named report.pdf on your Desktop.", [tool("PowerShell", "Get-ChildItem ~/Desktop -Filter report.pdf")])).toEqual(["absence"]);
    expect(unbacked("There's no file named report.pdf on your Desktop.", [tool("Bash", "find ~/Desktop -iname report.pdf")])).toEqual([]);
    expect(checkClaims("I don't know.", [])).toEqual([]);
  });

  it("logs ids, kinds and target classes only, never the reply's words", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claim-check-"));
    const secrets = ["Bluebird", "Falcon", "Orchard", "Lantern", "sk-ant-api03-Zq9xVb7KpL2mN4rT6wY8", "jane.doe", "jane", "doe", "example", "system tray"];
    try {
      logReplyClaims(dir, { threadId: "th1", messageId: "m1", botId: "b1", text: "At Work, quit ChatGPT from the system tray.", rows: [] });
      logReplyClaims(dir, { threadId: "th1", messageId: "m2", text: "Hi!", rows: [] });
      logReplyClaims(dir, { threadId: "th1", messageId: "m4", text: "PR #294 is merged.", rows: [tool("Bash", "echo 'PR #294 merged' >> notes.md")] });
      logReplyClaims(dir, { threadId: "g1", messageId: "m3", room: true, text: "Project Bluebird Falcon Orchard Lantern: fixed.\nsk-ant-api03-Zq9xVb7KpL2mN4rT6wY8 is now live on mail.example.com.\nThere's no inbox named jane.doe@example.com.\nEverything for Bluebird works, tell your dad.", rows: [] });
      await claimLogIdle();
      const log = readFileSync(join(dir, CLAIM_LOG), "utf8");
      const entries = log.trim().split("\n").map((line) => JSON.parse(line));
      expect(entries.slice(0, 3).map(({ messageId, unbacked: count, unknown, claims }) => ({ messageId, count, unknown, claims }))).toEqual([
        { messageId: "m1", count: 1, unknown: 0, claims: [{ kind: "errand", on: ["app", "pc"], backed: false }] },
        { messageId: "m2", count: 0, unknown: 0, claims: [] },
        { messageId: "m4", count: 0, unknown: 1, claims: [{ kind: "state", on: ["pr"], backed: false, unknown: "silent" }] },
      ]);
      expect(entries[3].claims.map(({ kind }: { kind: string }) => kind)).toEqual(["state", "state", "absence", "others"]);
      for (const word of secrets) expect(log.toLowerCase()).not.toContain(word.toLowerCase());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says once when a burst fills the queue, and again only after it drained", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claim-check-"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const burst = () => { for (let i = 0; i < 80; i++) logReplyClaims(dir, { threadId: "th1", messageId: `m${i}`, text: "Hi!", rows: [] }); };
      burst();
      await claimLogIdle();
      expect(warn).toHaveBeenCalledTimes(1);
      burst();
      await claimLogIdle();
      expect(warn).toHaveBeenCalledTimes(2);
      expect(readFileSync(join(dir, CLAIM_LOG), "utf8").trim().split("\n")).toHaveLength(128);
    } finally {
      warn.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does all file work after the caller returns and keeps a failing history reader inside the check", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claim-check-"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(() => logReplyClaims(dir, { threadId: "th1", messageId: "m1", text: "PR #2437 is merged.", rows: [], before: () => { throw new Error("store closed"); } })).not.toThrow();
      expect(existsSync(join(dir, "diag"))).toBe(false);
      logReplyClaims(dir, { threadId: "th1", messageId: "m2", text: "PR #2438 is merged.", rows: [tool("Bash", "gh pr view 2438", ["state: MERGED"])] });
      await claimLogIdle();
      expect(error).toHaveBeenCalledWith("claim check failed:", "store closed");
      expect(readFileSync(join(dir, CLAIM_LOG), "utf8").trim().split("\n").map((line) => JSON.parse(line).messageId)).toEqual(["m2"]);
    } finally {
      error.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
