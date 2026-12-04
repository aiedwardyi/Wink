import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { CLAIM_LOG, checkClaims, logReplyClaims } from "./claim-check.ts";
import type { Message } from "./store.ts";

let n = 0;
const tool = (name: string, input = "", output: string[] = []): Message => ({ id: `t${++n}`, role: "bot", kind: "activity", at: n, tool: { name, ok: true, detail: { input, output } } });
const unbacked = (text: string, rows: Message[] = [], options = {}) => checkClaims(text, rows, options).filter((claim) => !claim.backed).map((claim) => claim.kind);
const encoded = (command: string) => Buffer.from(command, "utf16le").toString("base64");
const FENCE = "```";

describe("claim check", () => {
  it("flags an app's live state on another PC that no tool looked at, and backs it once ssh did", () => {
    const said = "When you're at Work: quit ChatGPT from the system tray. It hides there instead of closing, and it's blocking a test there.";
    expect(unbacked(said, [tool("Bash", "cat GATE-COLD-CLOCK3B.md")])).toEqual(["errand", "state"]);
    expect(unbacked(said, [tool("Bash", "ssh work \"powershell -NoProfile -Command Get-Process ChatGPT\"")])).toEqual([]);
    expect(unbacked(said, [tool("Bash", `ssh work powershell -EncodedCommand ${encoded("Get-Process ChatGPT")}`)])).toEqual([]);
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
    expect(unbacked(said, [tool("mcp__agents__web_read", JSON.stringify({ url: "https://railway.com/account/tokens" }))], { room: true })).toEqual([]);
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

  it("logs one line per reply with kinds and targets, never the reply's words", () => {
    const dir = mkdtempSync(join(tmpdir(), "claim-check-"));
    try {
      logReplyClaims(dir, { threadId: "th1", messageId: "m1", botId: "b1", text: "At Work, quit ChatGPT from the system tray.", rows: [] });
      logReplyClaims(dir, { threadId: "th1", messageId: "m2", text: "Hi!", rows: [] });
      const log = readFileSync(join(dir, CLAIM_LOG), "utf8");
      expect(log.trim().split("\n").map((line) => JSON.parse(line)).map(({ messageId, unbacked: count, claims }) => ({ messageId, count, claims }))).toEqual([
        { messageId: "m1", count: 1, claims: [{ kind: "errand", targets: ["chatgpt", "pc:work"], backed: false }] },
        { messageId: "m2", count: 0, claims: [] },
      ]);
      expect(log).not.toContain("system tray");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
