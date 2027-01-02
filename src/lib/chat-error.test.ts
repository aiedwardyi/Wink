// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { applyLocale, translate, type Translate } from "./i18n";
import { ErrorRow } from "../components/ChatView";
import { RoomToolChip } from "../components/GroupView";
import { localizeServerLine } from "./activity-runs";

const en: Translate = (key, vars) => translate("en", key, vars);
const ko: Translate = (key, vars) => translate("ko", key, vars);

vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("../state/store")>(),
  useStore: () => ({ state: { bots: [{ id: "atlas", name: "Atlas" }], instances: [] }, dispatch: vi.fn() }),
}));

describe("chat errors", () => {
  it.each([
    "failed to write Claude prompt to stdin: write EPIPE",
    "claude session stdin is not writable",
    "write EPIPE",
    "write EOF",
    "write after end",
    "Cannot call write after a stream was destroyed",
    "MSP write EPIPE",
    "serve exited before turn/start",
    "codex exited null before turn/completed",
    "grok exited 1 before the prompt result: broken pipe",
    "muse exited before the turn completed",
  ])("explains an engine failure without technical details: %s", async (line) => {
    const { chatErrorText } = await import("./error-text");
    expect(chatErrorText(`error: ${line}`, "Wink", en)).toEqual({ text: "The reply stopped partway. You can try again.", raw: undefined });
    expect(chatErrorText(`error: ${line}`, "Wink", ko)).toEqual({ text: "답장이 중간에 멈췄어요. 다시 해 볼 수 있어요.", raw: undefined });
  });

  it("says Gemini closed before it got the message, with the pipe error under Details", async () => {
    const { chatErrorText } = await import("./error-text");
    const line = "failed to write Antigravity prompt to stdin: write EOF";
    expect(chatErrorText(`error: ${line}`, "Wink", en)).toEqual({ text: "Gemini closed before it got your message. You can send it again.", raw: line });
    expect(chatErrorText(`error: ${line}`, "Wink", ko)).toEqual({ text: "메시지를 받기 전에 Gemini가 닫혔어요. 다시 보내 볼 수 있어요.", raw: line });
  });

  it("localizes API credit promo failures without raw details", async () => {
    const { chatErrorText } = await import("./error-text");
    for (const line of ["codex_byok_restricted_by_api_credit_promo", "This OpenAI key's org is on API credit, which Codex can't use. Pick another Codex account."]) {
      expect(chatErrorText(`error: ${line}`, "Wink", en)).toEqual({ text: "Codex can't use this OpenAI key's free credit. You can pick another Codex account.", raw: undefined });
      expect(chatErrorText(`error: ${line}`, "Wink", ko)).toEqual({ text: "Codex는 이 OpenAI 키의 무료 크레딧을 쓸 수 없어요. 다른 Codex 계정을 골라 보세요.", raw: undefined });
    }
  });

  it("says a group with nobody to answer in plain words, in both languages", async () => {
    const { chatErrorText } = await import("./error-text");
    const line = "error: No active room members can respond — restore an archived bot or add an active member.";
    expect(chatErrorText(line, "Wink", en)).toEqual({ text: "No bot in this group can answer. Add one in Members.", raw: undefined });
    expect(chatErrorText(line, "Wink", ko)?.text).toContain("봇");
    expect(chatErrorText(line, "Wink", ko)?.text).not.toContain("Details");
  });

  it("localizes a send refused for a signed-out account", async () => {
    const { classifyChatError } = await import("../../shared/chat-error");
    const { chatBannerError } = await import("./error-text");
    const line = "This account is signed out. Sign in again, then send your message.";
    expect(classifyChatError(line)).toEqual({ kind: "known", key: "errors.signedOut" });
    try {
      applyLocale("ko");
      expect(chatBannerError(new Error(line))).toBe("로그아웃됐어요. 다시 로그인한 뒤 보내세요.");
    } finally {
      applyLocale("en");
    }
  });

  it("localizes a send held for a missing CLI or an unconfirmed sign-in", async () => {
    const { chatBannerError } = await import("./error-text");
    try {
      applyLocale("ko");
      expect(chatBannerError(new Error("Claude isn't installed or isn't answering on this PC."))).toBe("이 PC에 Claude 앱이 아직 없거나 응답하지 않아요. 설정 > 연결에서 설치할 수 있어요.");
      expect(chatBannerError(new Error("Grok isn't installed or isn't answering on this PC."))).toBe("이 PC에 Grok 앱이 아직 없거나 응답하지 않아요. 설정 > 연결에서 설치할 수 있어요.");
      expect(chatBannerError(new Error("This account's sign-in isn't confirmed yet."))).toBe("이 계정의 로그인이 아직 확인되지 않았어요. 설정 > 연결에서 로그인을 마칠 수 있어요.");
    } finally {
      applyLocale("en");
    }
  });

  it("says in both languages when the engine or the sign-in ended a reply nobody stopped", async () => {
    const { chatBannerError } = await import("./error-text");
    try {
      expect(chatBannerError(new Error("Grok stopped this reply on its own"))).toBe("Grok ended this reply early. You can send your message again.");
      expect(chatBannerError(new Error("the sign-in changed while the reply was starting"))).toBe("The sign-in changed while the reply was starting. Send your message again.");
      applyLocale("ko");
      expect(chatBannerError(new Error("Grok stopped this reply on its own"))).toBe("Grok 쪽에서 답장을 일찍 끝냈어요. 메시지를 다시 보내 볼 수 있어요.");
      expect(chatBannerError(new Error("the sign-in changed while the reply was starting"))).toBe("답변을 시작하는 동안 로그인이 바뀌었어요. 메시지를 다시 보내 주세요.");
    } finally {
      applyLocale("en");
    }
  });

  it("names a failed Grok hook in both languages with its reason under Details", () => {
    const line = "Grok hook failed (재판기록_대화기록): ~/scoop/python.exe: can't open file 'G:/대화기록_게이트.py'";
    for (const [locale, expected] of [
      ["en", "A custom setting on this PC stopped Grok from replying. You can turn that setting off, then send again."],
      ["ko", "이 PC의 사용자 설정 하나가 Grok의 답장을 막았어요. 그 설정을 끈 뒤 다시 보내 보세요."],
    ] as const) {
      applyLocale(locale);
      try {
        const html = renderToStaticMarkup(createElement(ErrorRow, { message: line, botId: "atlas", botName: "Atlas", onRetry: () => {} }));
        expect(html).toContain(expected);
        expect(html).toMatch(/<details[^>]*><summary[^>]*>[^<]+<\/summary><div[^>]*>재판기록_대화기록: ~\/scoop\/python\.exe: can&#x27;t open file &#x27;G:\/대화기록_게이트\.py&#x27;<\/div><\/details>/);
      } finally {
        applyLocale("en");
      }
    }
  });

  it("keeps an unknown engine cancel category under Details", () => {
    const html = renderToStaticMarkup(createElement(ErrorRow, { message: "Grok stopped this reply on its own (QuotaGuard)", botId: "atlas", botName: "Atlas" }));
    expect(html).toContain("Grok ended this reply early. You can send your message again.");
    expect(html).toMatch(/<details[^>]*>.*QuotaGuard.*<\/details>/);
  });

  it.each([
    ["this group is working or waiting on you - finish that turn first", "This group is working or waiting on you. Finish that turn first.", "이 그룹이 작업 중이거나 내 응답을 기다리고 있어요. 그 턴을 먼저 끝내 주세요."],
    ["this group is working - stop that turn first", "This group is working. Stop that turn first.", "이 그룹이 작업 중이에요. 그 턴을 먼저 멈춰 주세요."],
  ])("says a busy group refusal in group words: %s", async (line, english, korean) => {
    const { chatBannerError } = await import("./error-text");
    for (const [locale, expected] of [["en", english], ["ko", korean]] as const) {
      applyLocale(locale);
      try {
        expect(chatBannerError(new Error(line))).toBe(expected);
      } finally {
        applyLocale("en");
      }
    }
  });

  it.each(["bot", "channel"])("shows a %s send task switch as a known failure in 1:1 and rooms", async (target) => {
    const { classifyChatError } = await import("../../shared/chat-error");
    const line = `the ${target} switched tasks before it could receive the message`;
    expect(classifyChatError(line)).toEqual({ kind: "known", key: "errors.sendTaskChanged" });
    for (const [locale, expected] of [
      ["en", "Not sent. The chat moved to another task. Send your message again."],
      ["ko", "전송되지 않았어요. 채팅이 다른 작업으로 바뀌었어요. 메시지를 다시 보내 주세요."],
    ] as const) {
      applyLocale(locale);
      try {
        const direct = renderToStaticMarkup(createElement(ErrorRow, { message: line, botId: "atlas", botName: "Atlas" }));
        const room = renderToStaticMarkup(createElement(RoomToolChip, {
          message: { id: "task-switch", at: 1, role: "bot", kind: "activity", from: { botId: "atlas", name: "Atlas", color: "blue" }, tool: { name: `error: ${line}`, ok: false } },
        }));
        expect(direct).toContain(expected);
        expect(room).toBe(direct);
        expect(direct).not.toContain("<details");
      } finally {
        applyLocale("en");
      }
    }
  });

  it.each([
    "a turn is already running on this thread",
    "turn cancelled before dispatch",
    "queued message could not start - the bot is still stopping its last turn - try again in a moment",
    "queued room turn could not start - no such task",
  ])("keeps internal guards out of red rows: %s", (message) => {
    expect(renderToStaticMarkup(createElement(ErrorRow, { message, botId: "atlas", botName: "Atlas" }))).toBe("");
  });

  it("translates known failures in both languages", async () => {
    const { chatErrorText } = await import("./error-text");
    expect(chatErrorText("no activity for 20 minutes - the turn was stopped", "Atlas", en))
      .toEqual({ text: "No reply for 20 minutes, so Wink stopped waiting. You can send it again." });
    expect(chatErrorText("no activity for 20 minutes - the turn was stopped", "Atlas", ko))
      .toEqual({ text: "20분 동안 답이 없어서 기다리기를 멈췄어요. 다시 보내 볼 수 있어요." });
    expect(localizeServerLine("error: no working engine supports this bot's current tools", ko)).toBe("이 모델을 사용할 수 없어요. 다른 모델을 선택해 주세요.");
  });

  it("puts an unknown raw line only inside closed details and keeps Retry", () => {
    const html = renderToStaticMarkup(createElement(ErrorRow, {
      message: "unrecognised driver failure: private stack fragment",
      botId: "atlas", botName: "Atlas", onRetry: () => {},
    }));
    expect(html).toContain("Atlas stopped before finishing. You can send it again.");
    expect(html).toContain("Retry");
    expect(html).toMatch(/<details[^>]*><summary[^>]*>Details<\/summary><div[^>]*>unrecognised driver failure: private stack fragment<\/div><\/details>/);
    expect(html).not.toContain("<details open");
  });

  it.each([
    ["connect ETIMEDOUT 203.0.113.7:443", "The service took too long to respond.", "서비스 응답이 너무 늦어요."],
    ["API Error: Request timed out.", "The service took too long to respond.", "서비스 응답이 너무 늦어요."],
    ["connect ECONNREFUSED 127.0.0.1:4096", "The service refused the connection.", "서비스에서 연결을 거부했어요."],
  ])("says a connection code in plain words in Details, above the code: %s", (message, english, korean) => {
    for (const [locale, expected] of [["en", english], ["ko", korean]] as const) {
      applyLocale(locale);
      try {
        const html = renderToStaticMarkup(createElement(ErrorRow, { message, botId: "atlas", botName: "Atlas" }));
        expect(html).toContain(translate(locale, "errors.unfinished", { bot: "Atlas" }));
        expect(html.replace(/ class="[^"]*"/g, "")).toContain(`</summary><div>${expected}</div><div>${message}</div></details>`);
      } finally {
        applyLocale("en");
      }
    }
  });

  it("does not hide unavailable models in the queued-error class", async () => {
    const { classifyChatError } = await import("../../shared/chat-error");
    expect(classifyChatError('queued message could not start - provider instance "gone" is unavailable - pick another model in settings')).toMatchObject({ kind: "known", key: "errors.model" });
    expect(classifyChatError("error: Jennova is not running on this PC")).toEqual({ kind: "known", key: "errors.model", raw: "Jennova is not running on this PC" });
  });

  it("renders a room failure exactly like a 1:1 failure", () => {
    const message = "unrecognised driver failure";
    const direct = renderToStaticMarkup(createElement(ErrorRow, { message, botId: "atlas", botName: "Atlas", onRetry: () => {} }));
    const room = renderToStaticMarkup(createElement(RoomToolChip, {
      message: { id: "row", at: 1, role: "bot", kind: "activity", from: { botId: "atlas", name: "Atlas", color: "blue" }, tool: { name: `error: ${message}`, ok: false } },
      onRetry: () => {},
    }));
    expect(room).toBe(direct);
    expect(room).not.toContain("error:");
    expect(room).not.toContain("font-mono");
  });

  it("only quiets the two internal usage refresh choices", async () => {
    const { quietUsageError } = await import("../../shared/chat-error");
    expect(quietUsageError("Usage refresh is not supported")).toBe(true);
    expect(quietUsageError("Claude refresh skipped to avoid Keychain prompts on macOS")).toBe(true);
    expect(quietUsageError("Sign in again in Claude")).toBe(false);
  });

  it("keeps existing setup instructions when the engine card is unavailable", () => {
    const html = renderToStaticMarkup(createElement(ErrorRow, { message: "Claude is not signed in.", botId: "atlas" }));
    expect(html).toContain("Claude is signed out on this PC. Sign in to keep going.");
    expect(html).not.toContain("<details");
  });
});

it("explains a saved teammate refusal in the chosen language", async () => {
  const { chatBannerError, chatErrorText } = await import("./error-text");
  const line = "루나 wasn't asked: the group was stopped.";
  const message = "그룹 작업이 중단돼 루나에게 요청하지 못했어요.";
  expect.soft(chatErrorText("error: " + line, "Fern", (key, vars) => translate("ko", key, vars))?.text).toBe(message);
  applyLocale("ko");
  try {
    expect(chatBannerError(new Error(line))).toBe(message);
  } finally {
    applyLocale("en");
  }
});
