// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { applyLocale, t } from "@/lib/i18n";
import { roomRetry } from "@/lib/room-retry";
import { turnRequest } from "@/lib/turn-request";
import type { Bot, Group, Message } from "@/state/store";
import { ErrorRow } from "./ChatView";
import { RoomToolChip } from "./GroupView";
import { RoutineRunCard } from "./RoutineRunCard";
import { WorkerRefusal } from "./WorkerRows";
import { replies } from "@/glass/GlassChat";

const engine = (instanceId: string, driverKind: string, model: string) => ({
  instanceId, driverKind, displayName: instanceId,
  models: { default: model, options: [{ id: model, label: model }] },
  snapshot: { state: "available", authenticated: true },
});
const instances = [engine("desk", "codex", "gpt-5.5"), engine("other", "claudeAgent", "claude-opus-5-6")];
const raw = "Changed diagnostic";
const message: Message = {
  id: "row", at: 2, role: "bot", kind: "activity", from: { botId: "a", name: "Atlas", color: "blue" }, turnLineId: "q",
  tool: { name: "error: " + raw, ok: false, safetyRefusal: "ChatGPT", engineId: "desk" },
};
const bot = { id: "a", name: "Atlas", threadId: "thread", modelSelection: { instanceId: "desk", model: "gpt-5.5" },
  messages: [{ id: "q", role: "user", kind: "text", text: "Hello", at: 1 }, message] } as Bot;
const state = { instances, bots: [bot], connected: true, hydrated: true, selectedId: bot.id, pendingQueued: {}, acceptedSends: {}, config: {} };
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state, dispatch: vi.fn() }),
}));

afterEach(() => applyLocale("en"));

it("does not borrow a typed request for a note or alarm that was refused", () => {
  for (const turnStart of ["note", "alarm"] as const) {
    expect(turnRequest([...bot.messages.slice(0, 1), { ...message, turnStart }], message.id)).toBeNull();
  }
});

it.each([{ autoReview: "enforce" }, { composio: true }, { computer: "local" }, { approvePeerComms: true }] as const)("keeps tool requirements %o when offering a different AI", requirement => {
  const html = renderToStaticMarkup(createElement(ErrorRow, {
    message: raw, botName: bot.name, botId: bot.id, safetyRefusal: "ChatGPT", onRetry: vi.fn(),
    switchFor: { bot: { ...bot, ...requirement }, threadId: bot.threadId, messageId: message.id },
  }));
  expect(html).not.toContain(t("model.choose"));
});

it.each(["en", "ko"] as const)("shows the same refusal and model picker in either chat in %s", locale => {
  applyLocale(locale);
  const group = { id: "room", threadId: "roomThread", memberIds: [bot.id], messages: bot.messages } as Group;
  const direct = renderToStaticMarkup(createElement(ErrorRow, {
    message: raw, botName: bot.name, botId: bot.id, safetyRefusal: "ChatGPT", onRetry: vi.fn(),
    switchFor: { bot, threadId: bot.threadId, messageId: message.id },
  }));
  const room = renderToStaticMarkup(createElement(RoomToolChip, { message, group, onRetry: vi.fn() }));
  for (const html of [direct, room]) {
    expect(html).not.toContain(t("composer.retry"));
    expect(html).toContain(t("model.choose"));
    expect(html).toContain("ChatGPT");
    expect(html).toContain(locale === "en" ? "safety check" : "안전 검사");
    expect(html.replaceAll("&#x27;", "'")).toContain(locale === "en" ? "Your bot isn't blocked. Write your next message" : "봇이 차단된 건 아니에요. 메시지를 이어서 보내");
    expect(html).toContain(locale === "en" ? "another AI" : "다른 AI");
    expect(html).toContain(raw);
  }
});

it.each(["everyone", "reply", "another member answered"])("offers the stopped member a switch without resending to the room - %s", kind => {
  const members = [bot, { ...bot, id: "b", name: "Blair" }];
  const address: Message = { ...bot.messages[0]!, replyToId: kind === "reply" ? "earlier" : undefined };
  const messages: Message[] = [
    { id: "earlier", role: "bot", kind: "text", text: "Ready", at: 0, from: message.from },
    address, message,
  ];
  if (kind === "another member answered") messages.push({
    id: "answer", at: 3, role: "bot", kind: "text", text: "Done", turnLineId: address.id,
    from: { botId: "b", name: "Blair", color: "blue" },
  });
  const group = { id: "room", threadId: "roomThread", messages, memberIds: ["a", "b"],
    defaultResponder: kind === "reply" ? { kind: "member", botId: "b" } : { kind: "everyone" } } as Group;
  expect(roomRetry(messages, members, group, group.threadId)).toBeNull();
  const show = () => renderToStaticMarkup(createElement(RoomToolChip, { message, group }));
  expect(show()).toContain(t("model.choose"));
  expect(show()).not.toContain(t("composer.retry"));
  messages.push({ ...address, id: "later" });
  expect(show()).not.toContain(t("model.choose"));
});

it.each(["en", "ko"] as const)("keeps the one-line reason in the small chat and alarm in %s", locale => {
  applyLocale(locale);
  const alarm: Message = { id: "r", at: 1, role: "bot", kind: "routine.run", routineRun: {
    runId: "run", routineId: "alarm", routineName: "Morning", status: "failed", error: raw, safetyRefusal: "ChatGPT",
  } };
  const html = renderToStaticMarkup(createElement(RoutineRunCard, { message: alarm })).replaceAll("&#x27;", "'");
  const line = t("chatNotice.safetyLine", { engine: "ChatGPT" });
  expect(replies(bot, "", t).at(-1)?.text).toContain(locale === "en" ? "Your bot isn't blocked" : "봇이 차단된 건 아니에요");
  const worker = (safetyRefusal?: "ChatGPT") => renderToStaticMarkup(createElement(WorkerRefusal, {
    activity: { state: "ended", at: 1, safetyRefusal },
  })).replaceAll("&#x27;", "'");
  expect(worker("ChatGPT")).toContain(line);
  expect(worker()).toBe("");
  expect(line).toContain(locale === "en" ? "safety check" : "안전 검사");
  expect(line).toContain(locale === "en" ? "only this reply" : "이번 답변만");
  expect(html).toContain(line);
  expect(html).not.toContain(t("routine.card.failed", { reason: "" }).trim());
  expect(html).not.toContain(t("composer.retry"));
});
