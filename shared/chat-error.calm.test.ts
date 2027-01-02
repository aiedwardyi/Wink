import { describe, expect, it } from "vitest";

import { translate, type Translate } from "../src/lib/i18n";
import { chatErrorText } from "../src/lib/error-text";
import { classifyChatError } from "./chat-error";

const en: Translate = (key, vars) => translate("en", key, vars);
const ko: Translate = (key, vars) => translate("ko", key, vars);

// name, the raw line a driver or the sync writes, its key, English, Korean
const ROWS: [string, string, string, string, string][] = [
  ["Claude subscription past due", "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), or use an Anthropic API key instead", "chatNotice.planBilling", "Claude can't use this account's plan right now. This usually means a payment needs updating on Claude's site. You can check billing there, or switch this bot to another account.", "지금은 이 계정의 Claude 플랜을 쓸 수 없어요. 보통 Claude 사이트에서 결제 정보를 업데이트하면 해결돼요. 그곳에서 결제를 확인하거나 다른 계정으로 바꿔 보세요."],
  ["Claude rate limit", "Claude API rate limit reached. Try again later.", "chatNotice.claudeBusy", "Claude is getting a lot of requests right now, so this reply stopped. You can send it again in a few minutes.", "지금 Claude에 요청이 몰려서 답장이 멈췄어요. 몇 분 뒤에 다시 보내 보세요."],
  ["history notice", "Canonical event history is incomplete: Wink could not write one or more events to disk. Live updates will continue.", "chatNotice.historyGap", "Wink couldn't save a few steps of this chat's history. The chat itself keeps working.", "이 대화 기록 일부를 저장하지 못했어요. 대화는 그대로 이어져요."],
  ["Gemini thought signature", "INVALID_ARGUMENT (code 400): Corrupted thought signature.", "chatNotice.geminiUnreadable", "Gemini couldn't read part of this chat and stopped. You can send it again.", "Gemini가 이 대화 일부를 읽지 못해서 멈췄어요. 다시 보내 볼 수 있어요."],
  ["Claude cut-off", "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null", "chatNotice.cutOff", "Claude's reply ended early without an answer. You can send it again.", "Claude의 답장이 답 없이 일찍 끝났어요. 다시 보내 볼 수 있어요."],
  ["Gemini closed early", "failed to write Antigravity prompt to stdin: write EOF", "chatNotice.closedBeforeMessage", "Gemini closed before it got your message. You can send it again.", "메시지를 받기 전에 Gemini가 닫혔어요. 다시 보내 볼 수 있어요."],
  ["Claude signed out", "Claude is not signed in.", "chatNotice.signedOut", "Claude is signed out on this PC. Sign in to keep going.", "이 PC에서 Claude 로그인이 풀렸어요. 로그인하면 이어서 할 수 있어요."],
  ["Windows command too long", "spawn failed: command line too long for Windows (40123 chars > 32767)", "chatNotice.commandTooLong", "This message is too long for Windows to hand to Gemini. Try a shorter message, or attach it as a file.", "Windows에서 Gemini로 넘기기엔 메시지가 너무 길어요. 줄이거나 파일로 첨부해 보세요."],
  ["overloaded after retries", "API Error: Repeated 529 Overloaded errors. The API is at capacity — this is usually temporary. Try again in a moment.", "chatNotice.overloaded", "Claude is very busy right now. Try again in a few minutes.", "지금 Claude 쪽이 많이 바빠요. 몇 분 뒤에 다시 해 보세요."],
  ["connection dropped", "read ECONNRESET", "chatNotice.connectionDropped", "The connection dropped partway. Check your internet, then send again.", "중간에 연결이 끊겼어요. 인터넷을 확인한 뒤 다시 보내 주세요."],
  ["Grok signed out", "Grok CLI is not signed in — run `grok login` in a terminal", "chatNotice.signedOutSettings", "Grok is signed out on this PC. You can sign in from Settings > Connections.", "이 PC에서 Grok 로그인이 풀렸어요. 설정 > 연결에서 로그인할 수 있어요."],
  ["Grok needs WSL", "Grok runs in WSL. Send it a message or press Check again to start WSL.", "chatNotice.wsl", "Grok needs Linux on Windows (WSL), which isn't ready on this PC yet. Send your message again to start it.", "Grok은 Windows용 Linux(WSL)가 있어야 하는데, 이 PC에는 아직 준비되지 않았어요. 메시지를 다시 보내면 시작해요."],
  ["Muse signed out", "Muse CLI is not signed in — run `muse login` in a terminal and complete the browser sign-in", "chatNotice.signedOutSettings", "Muse is signed out on this PC. You can sign in from Settings > Connections.", "이 PC에서 Muse 로그인이 풀렸어요. 설정 > 연결에서 로그인할 수 있어요."],
  ["Claude account not signed in", "Sign in to this Claude account before starting a turn", "chatNotice.accountSignIn", "Sign in to this Claude account first, then send again.", "먼저 이 Claude 계정에 로그인한 뒤 다시 보내 주세요."],
  ["Gemini message too large", "This Gemini prompt is too large for a read-only turn that cannot read files.", "chatNotice.geminiTooLarge", "This message is too big for Gemini to take in one go. Try a shorter message.", "Gemini가 한 번에 받기엔 메시지가 너무 길어요. 조금 줄여서 보내 주세요."],
  ["message bigger than its model", "This message is too big for Jennova 0.1", "chatNotice.tooLarge", "This message is too big for Jennova 0.1 to take in one go. Try a shorter message.", "Jennova 0.1에 한 번에 보내기엔 메시지가 너무 길어요. 조금 줄여서 보내 주세요."],
  ["turn that outgrew its model", "This turn grew too long for Jennova 0.1", "errors.engine", en("errors.engine"), ko("errors.engine")],
  ["chat its model has no room for", "This chat needs more room than Jennova 0.1", "chatNotice.chatTooLong", "This chat is too long for Jennova 0.1. Pick a model that handles longer chats.", "대화가 너무 길어서 Jennova 0.1에서는 이어갈 수 없어요. 더 긴 대화를 다루는 모델을 골라 주세요."],
  ["Claude closed early", "claude exited 1 before result: Error: stream closed", "chatNotice.closedEarly", "Claude closed before it finished. You can send it again.", "Claude가 끝내기 전에 닫혔어요. 다시 보내 볼 수 있어요."],
  ["Codex signed out", "Codex is not signed in.", "chatNotice.signedOut", "Codex is signed out on this PC. Sign in to keep going.", "이 PC에서 Codex 로그인이 풀렸어요. 로그인하면 이어서 할 수 있어요."],
  ["Codex needs ChatGPT Plus", "To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.", "chatNotice.codexPlus", "Codex needs a ChatGPT Plus plan or higher. You can upgrade on ChatGPT's site, or pick another AI.", "Codex를 쓰려면 ChatGPT Plus 이상 플랜이 필요해요. ChatGPT 사이트에서 업그레이드하거나 다른 AI를 골라 보세요."],
  ["Agentic Mode pause", "Agentic Mode paused: two tries made no progress", "chat.keepGoingPaused", en("chat.keepGoingPaused"), ko("chat.keepGoingPaused")],
  ["Agentic Mode needs the person", "Agentic Mode needs your help before it can keep going: Which repo?\nSign in to Drive", "chat.keepGoingWaiting", "Agentic Mode needs your help before it can keep going: Which repo?\nSign in to Drive", "에이전트 모드가 이어서 일하려면 도움이 필요해요: Which repo?\nSign in to Drive"],
];

describe("each chat error reason says what happened", () => {
  it("explains a saved group refusal without the original error or path", () => {
    expect(classifyChatError("error: 루나 wasn't asked: spawn failed: C:\\private\\engine.exe.")).toEqual({
      kind: "known", key: "errors.mentionStart", vars: { name: "루나" },
    });
    expect(classifyChatError("error: 루나 wasn't asked: the durable room task record could not be flushed.")).toEqual({
      kind: "known", key: "errors.mentionSave", vars: { name: "루나" },
    });
  });

  it.each(ROWS)("%s", (_name, raw, key, english, korean) => {
    for (const line of [raw, `error: ${raw}`, `queued message could not start - ${raw}`]) {
      expect(classifyChatError(line)).toMatchObject({ kind: "known", key });
    }
    expect(chatErrorText(`error: ${raw}`, "Atlas", en)?.text).toBe(english);
    expect(chatErrorText(`error: ${raw}`, "Atlas", ko)?.text).toBe(korean);
    expect(chatErrorText(`error: ${raw}`, "Atlas", en)?.text).not.toBe(en("errors.unfinished", { bot: "Atlas" }));
  });

  it.each([
    ["Claude's own signed-out words", "Not logged in · Please run /login", "chatNotice.signedOut"],
    ["Gemini signed out", "Gemini is not signed in.", "chatNotice.signedOut"],
    ["the older Agentic Mode line", "Keep going paused: two tries in a row made no progress on the approved steps", "chat.keepGoingPaused"],
    ["an overloaded_error", "overloaded_error (529)", "chatNotice.overloaded"],
    ["a failed fetch", "fetch failed", "chatNotice.connectionDropped"],
    ["a socket hang up", "socket hang up", "chatNotice.connectionDropped"],
    ["the organization plan ended", "Claude Code can't use your Claude subscription, usually because your organization's payment is past due, its plan has ended · Ask an owner of your organization to check the plan at https://claude.ai/admin-settings/billing and your seat", "chatNotice.planBilling"],
  ])("knows %s too", (_name, raw, key) => {
    expect(classifyChatError(raw)).toMatchObject({ kind: "known", key });
  });

  it("names the AI app from its own words, else the bot", () => {
    expect(chatErrorText("Codex is not signed in.", "Atlas", ko)?.text).toBe("이 PC에서 Codex 로그인이 풀렸어요. 로그인하면 이어서 할 수 있어요.");
    expect(chatErrorText("Muse CLI is not signed in — run `muse login` in a terminal", "Atlas", en)?.text).toBe("Muse is signed out on this PC. You can sign in from Settings > Connections.");
    expect(chatErrorText("provider overloaded, try again", "Atlas", en)?.text).toBe("Atlas is very busy right now. Try again in a few minutes.");
  });

  it("keeps the AI app's own words for Details and its billing link for the button", () => {
    const [, raw] = ROWS[0]!;
    expect(classifyChatError(raw)).toMatchObject({ raw, card: "final", link: "https://claude.ai/settings/billing" });
    expect(classifyChatError(ROWS[1]![1])).toMatchObject({ raw: ROWS[1]![1] });
    expect(classifyChatError(ROWS[2]![1])).toMatchObject({ card: "notice" });
  });

  it.each([
    ["Agent Platform API has not been used in project atlas-notes before or it is disabled.", "chatNotice.serviceOff"],
    ["API disabled", "chatNotice.serviceOff"],
    ["This account is not eligible for Antigravity.", "chatNotice.accountRefused"],
    ["Verify your account to continue.", "chatNotice.accountRefused"],
    ["Eligibility check failed: account ineligible. Please log out (/logout) and log back in (/login).", "chatNotice.accountRefused"],
    ["HTTP 403", "chatNotice.accountRefused"],
    ["PERMISSION_DENIED", "chatNotice.accountRefused"],
  ])("names Google's refusal of an account and keeps its words for Details: %s", (raw, key) => {
    expect(classifyChatError(`error: ${raw}`, true)).toMatchObject({ kind: "known", key, raw });
  });

  it.each([
    "Prompt is too long · the provider said: request (17458 tokens) exceeds the available context size (16384 tokens), try increasing it", "Prompt is too long",
    "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.", "This model's maximum prompt length is 131072 but the request contains 140211 tokens.",
  ])("never shows an engine's own words about size: %s", (raw) => {
    expect(classifyChatError(`error: ${raw}`)).toEqual({ kind: "known", key: "errors.engine" });
  });

  it.each([
    ["Grok hook failed (pre-send gate): refused file 'prompt is too long.txt'", "errors.hookDenied"],
    ["claude exited 3 before result: could not load C:/notes/prompt is too long.txt", "chatNotice.closedEarly"],
    ["codex exited 1 before turn/completed: prompt is too long", "errors.engine"],
    ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null prompt is too long", "chatNotice.cutOff"],
    ["File refused: cannot read 'prompt is too long.txt'", undefined],
    ["File refused: cannot read \"prompt is too long - John's notes.txt\"", undefined],
    ["Project folder not found: D:/notes/prompt is too long", undefined],
  ])("leaves a reason that only quotes those words what it is: %s", (raw, key) => {
    const error = classifyChatError(`error: ${raw}`);
    expect("key" in error ? error.key : undefined).toBe(key);
  });

  it("puts a hook's name and message in Details", () => {
    expect(classifyChatError("Grok hook failed (pre-send gate): python.exe: can't open file 'gate.py'"))
      .toMatchObject({ key: "errors.hookDenied", vars: { engine: "Grok", hook: "pre-send gate" }, raw: "pre-send gate: python.exe: can't open file 'gate.py'" });
    expect(classifyChatError("Claude hook failed (pre-send gate)")).toMatchObject({ key: "errors.hookDenied", raw: "pre-send gate" });
  });

  it("leaves other engines' stdin and exit lines on the engine line", () => {
    for (const line of ["failed to write Claude prompt to stdin: write EPIPE", "codex exited null before turn/completed", "write ECONNRESET"]) {
      expect(classifyChatError(line)).toEqual({ kind: "known", key: "errors.engine" });
    }
  });
});
