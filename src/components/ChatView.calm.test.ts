// @vitest-environment happy-dom
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";

import { applyLocale, translate, type Translate } from "@/lib/i18n";
import { StoreProvider, type Bot, type InstanceInfo, type Message } from "@/state/store";
import { replies } from "@/glass/GlassChat";
import { ErrorRow } from "./ChatView";
import { RoomToolChip } from "./GroupView";

const BOT = "Sunflower Research Assistant for the Quarterly Planning Team";
const escaped = (text: string) => renderToStaticMarkup(createElement(Fragment, null, text));
const outside = (html: string) => html.replace(/<details[\s\S]*?<\/details>/g, "");
const details = (html: string) => /<details[^>]*>[\s\S]*?<\/details>/.exec(html)?.[0] ?? "";
const row = (message: string, onRetry: (() => void) | undefined = () => {}) =>
  renderToStaticMarkup(createElement(ErrorRow, { message, botId: "atlas", botName: BOT, onRetry }));

afterEach(() => applyLocale("en"));

// name, raw line, a piece of the AI app's or Wink's own words that only Details may show, English line
const RETRY: [string, string, string, string][] = [
  ["Claude rate limit", "Claude API rate limit reached. Try again later.", "rate limit reached", "Claude is getting a lot of requests right now, so this reply stopped. You can send it again in a few minutes."],
  ["Gemini thought signature", "INVALID_ARGUMENT (code 400): Corrupted thought signature.", "Corrupted thought signature", "Gemini couldn&#x27;t read part of this chat and stopped. You can send it again."],
  ["Claude cut-off", "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null", "ede_diagnostic", "Claude&#x27;s reply ended early without an answer. You can send it again."],
  ["Gemini closed early", "failed to write Antigravity prompt to stdin: write EOF", "write EOF", "Gemini closed before it got your message. You can send it again."],
  ["overloaded", "API Error: Repeated 529 Overloaded errors. The API is at capacity.", "Repeated 529", "Claude is very busy right now. Try again in a few minutes."],
  ["connection dropped", "read ECONNRESET", "ECONNRESET", "The connection dropped partway. Check your internet, then send again."],
  ["Claude closed early", "claude exited 1 before result: Error: stream closed", "before result", "Claude closed before it finished. You can send it again."],
];

describe("calm chat error cards", () => {
  it.each(RETRY)("%s: says what happened, keeps Retry, and folds the raw words into Details", (_name, raw, words, english) => {
    const html = row(raw);
    expect(html).toContain(english);
    expect(html).toContain("Retry");
    expect(html).not.toContain("couldn&#x27;t finish that");
    expect(outside(html)).not.toContain(words);
    expect(details(html)).toContain(words);
    expect(html).not.toContain("<details open");
  });

  it.each([
    ["history notice", "Canonical event history is incomplete: Wink could not write one or more events to disk. Live updates will continue.", "Wink couldn&#x27;t save a few steps of this chat&#x27;s history. The chat itself keeps working.", "Canonical event history"],
  ])("%s: a calm notice with an info mark, no Retry and no catch-all", (_name, raw, english, words) => {
    const html = row(raw);
    expect(html).toContain(english);
    expect(html).toContain("lucide-info");
    expect(html).not.toMatch(/lucide-(?:triangle-alert|alert-triangle)/);
    expect(html).not.toContain("Retry");
    expect(html).not.toContain("couldn&#x27;t finish that");
    expect(html).not.toContain("danger");
    if (words) {
      expect(outside(html)).not.toContain(words);
      expect(details(html)).toContain(words);
    } else expect(html).not.toContain("<details");
  });

  it("offers Check billing instead of Retry when the trial ends", () => {
    const html = row("Your Pro trial has expired.");
    expect(outside(html)).toMatch(/<a href="https:\/\/claude\.ai\/settings\/billing"[^>]*>Check billing<\/a>/);
    expect(details(html)).toContain("Your Pro trial has expired.");
    expect(html).not.toContain("Retry");
  });

  it("Claude billing: no Retry, Claude's words in Details, and a button to the link Claude gave", () => {
    const raw = "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), or use an Anthropic API key instead";
    const html = row(raw);
    expect(html).toContain("Claude can&#x27;t use this account&#x27;s plan right now.");
    expect(html).not.toContain("Retry");
    expect(outside(html)).not.toContain("Pay or renew");
    expect(details(html)).toContain("Pay or renew");
    expect(outside(html)).toMatch(/<a href="https:\/\/claude\.ai\/settings\/billing" target="_blank" rel="noreferrer"[^>]*>Check billing<\/a>/);
    expect(html).not.toContain("danger");
  });

  it.each([
    ["Windows command too long", "spawn failed: command line too long for Windows (40123 chars > 32767)", "This message is too long for Windows to hand to Gemini. Try a shorter message, or attach it as a file.", "command line too long"],
    ["Gemini message too large", "This Gemini prompt is too large for a read-only turn that cannot read files.", "This message is too big for Gemini to take in one go. Try a shorter message.", "read-only turn"],
  ])("%s: a guide card without Retry", (_name, raw, english, words) => {
    const html = row(raw);
    expect(html).toContain(english);
    expect(html).not.toContain("Retry");
    expect(outside(html)).not.toContain(words);
  });

  it("a message bigger than its model: one plain line, no Retry and no Details", () => {
    const html = row("This message is too big for Jennova 0.1");
    expect(html).toContain("This message is too big for Jennova 0.1 to take in one go. Try a shorter message.");
    expect(html).not.toMatch(/Retry|<details/);
  });

  it.each([
    ["Claude signed out", "Claude is not signed in.", "Claude is signed out on this PC. Sign in to keep going.", "not signed in"],
    ["Claude's own signed-out words", "Not logged in · Please run /login", "Claude is signed out on this PC. Sign in to keep going.", "/login"],
    ["Codex signed out", "Codex is not signed in.", "Codex is signed out on this PC. Sign in to keep going.", "not signed in"],
    ["Gemini signed out", "Gemini is not signed in.", "Gemini is signed out on this PC. Sign in to keep going.", "not signed in"],
    ["Grok signed out", "Grok CLI is not signed in — run `grok login` in a terminal", "Grok is signed out on this PC. You can sign in from Settings &gt; Connections.", "grok login"],
    ["Muse signed out", "Muse CLI is not signed in — run `muse login` in a terminal and complete the browser sign-in", "Muse is signed out on this PC. You can sign in from Settings &gt; Connections.", "muse login"],
    ["Grok needs WSL", "Grok runs in WSL. Send it a message or press Check again to start WSL.", "Grok needs Linux on Windows (WSL), which isn&#x27;t ready on this PC yet. Send your message again to start it.", "Check again"],
    ["Claude account not signed in", "Sign in to this Claude account before starting a turn", "Sign in to this Claude account first, then send again.", "before starting a turn"],
  ])("%s: calm words on the plain card while the AI app's card is unavailable", (_name, raw, english, words) => {
    const html = row(raw);
    expect(html).not.toContain("data-sign-in-card");
    expect(html).toContain(english);
    expect(html).toContain("Retry");
    expect(html).not.toContain(words);
    expect(html).not.toContain("<details");
    expect(html).not.toContain("couldn&#x27;t finish that");
  });

  it("Codex needs ChatGPT Plus: the AI app's guide card, no Retry", () => {
    const html = row("To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.");
    expect(html).toContain("data-sign-in-card");
    expect(html).toContain("Codex needs a ChatGPT Plus plan or higher. You can upgrade on ChatGPT&#x27;s site, or pick another AI.");
    expect(html).toContain('href="https://chatgpt.com/explore/plus"');
    expect(html).toContain("Check billing");
    expect(html.replace(/<[^>]*>/g, "")).not.toContain("explore/plus");
    expect(html).not.toContain("Retry");
    expect(html).not.toContain("danger");
  });

  it("puts the calm words on the setup card instead of the AI app's English", () => {
    // SAFETY: the setup row reads only these fields.
    const grok = { instanceId: "grok", driverKind: "grokAgent", displayName: "Grok", models: { default: "grok-5", options: [] }, snapshot: { state: "unavailable" }, install: { login: { args: ["login"] }, signInCommand: "grok login" } } as InstanceInfo;
    const html = renderToStaticMarkup(createElement(ErrorRow, { message: "Grok runs in WSL. Send it a message or press Check again to start WSL.", botId: "atlas", botName: BOT, setupInstance: grok, onRetry: () => {} }));
    expect(html).toContain("Grok needs Linux on Windows (WSL), which isn&#x27;t ready on this PC yet.");
    expect(html).not.toContain("Grok runs in WSL.");
  });

  it("keeps a raw sign-in error off the setup card and the account card's hover", () => {
    const raw = "unexpected status 401 Unauthorized: token_expired";
    // SAFETY: the setup row reads only these fields.
    const codex = { instanceId: "codex", driverKind: "codex", displayName: "Codex", models: { default: "gpt", options: [] }, snapshot: { state: "unavailable" } } as InstanceInfo;
    const card = (setupInstance: InstanceInfo, bound: boolean) => renderToStaticMarkup(createElement(ErrorRow, { message: raw, botId: "atlas", botName: BOT, setupInstance, bound, onRetry: () => {} }));
    expect(outside(card(codex, false))).toContain("stopped before finishing. You can send it again.");
    expect(outside(card(codex, false))).not.toContain(raw);
    expect(details(card(codex, false))).toContain(raw);
    expect(card({ ...codex, snapshot: { ...codex.snapshot, state: "available" } }, true)).not.toContain(raw);
  });

  it.each([
    ["off", "The bot turned off Agentic Mode.", "The bot turned off Agentic Mode."],
    ["pause", "Agentic Mode paused: two tries made no progress", translate("en", "chat.keepGoingPaused")],
    ["need", "Agentic Mode needs your help before it can keep going: Which repo?", "Agentic Mode needs your help before it can keep going: Which repo?"],
  ])("Agentic Mode %s reads as its plain line, not the error card", (_name, raw, english) => {
    const html = row(raw);
    expect(html).toContain(escaped(english));
    expect(html).not.toContain("Retry");
    expect(html).not.toContain("bg-inset");
    expect(html).not.toContain("<details");
    expect(html).not.toContain("couldn&#x27;t finish that");
  });

  it("speaks Korean on every kind of card", () => {
    applyLocale("ko");
    expect(row("INVALID_ARGUMENT (code 400): Corrupted thought signature.")).toContain("Gemini가 이 대화 일부를 읽지 못해서 멈췄어요. 다시 보내 볼 수 있어요.");
    expect(row("Claude is not signed in.")).toContain("이 PC에서 Claude 로그인이 풀렸어요. 로그인하면 이어서 할 수 있어요.");
    const billing = row("Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly)");
    expect(billing).toContain("지금은 이 계정의 Claude 플랜을 쓸 수 없어요.");
    expect(billing).toContain(">결제 확인하기</a>");
    expect(row("The bot turned off Agentic Mode.")).toContain("봇이 에이전트 모드를 껐어요.");
    expect(row("Agentic Mode paused: two tries made no progress")).toContain(translate("ko", "chat.keepGoingPaused"));
  });

  it("a hook's name and message sit in Details", () => {
    const html = row("Grok hook failed (pre-send gate): python.exe: can't open file 'gate.py'");
    expect(details(html)).toContain("pre-send gate: python.exe: can&#x27;t open file &#x27;gate.py&#x27;");
  });

  it("draws an old group row the same as a 1:1 row", () => {
    for (const raw of ["Canonical event history is incomplete: Wink could not write one or more events to disk. Live updates will continue.", "Claude API rate limit reached. Try again later.", "Grok runs in WSL. Send it a message or press Check again to start WSL."]) {
      const direct = renderToStaticMarkup(createElement(ErrorRow, { message: raw, botId: "atlas", botName: "Atlas", onRetry: () => {} }));
      const room = renderToStaticMarkup(createElement(StoreProvider, null, createElement(RoomToolChip, {
        message: { id: "row", at: 1, role: "bot", kind: "activity", from: { botId: "atlas", name: "Atlas", color: "blue" }, tool: { name: `error: ${raw}`, ok: false } },
        onRetry: () => {},
      })));
      expect(room).toBe(direct);
    }
  });

  it("shows the calm line for an old row in the Glass chat", () => {
    const t: Translate = (key, vars) => translate("en", key, vars);
    // SAFETY: plain transcript rows with the fields replies reads.
    const messages = [
      { id: "u", at: 1, role: "user", kind: "text", text: "hi" },
      { id: "e", at: 2, role: "bot", kind: "activity", tool: { name: "error: Claude API rate limit reached. Try again later.", ok: false } },
    ] as Message[];
    // SAFETY: replies reads only the name, busy flag and messages.
    const bot = { id: "atlas", name: "Atlas", busy: false, messages } as Bot;
    expect(replies(bot, "", t).at(-1)?.text).toBe("Claude is getting a lot of requests right now, so this reply stopped. You can send it again in a few minutes.");
  });
});
