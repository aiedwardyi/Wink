import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AskUserRecord } from "./AskUserRecord";
import { isOnboardingCard } from "./OptionCard";
import { applyLocale } from "@/lib/i18n";
import { pinnedQuestion } from "@/lib/open-question";
import type { Message } from "@/state/store";

const ask = (id: string, card: Partial<NonNullable<Message["card"]>> = {}): Message => ({
  id,
  role: "bot",
  kind: "options",
  at: 1,
  card: { title: "Your bot has a question", subtitle: "Prod or staging?", options: ["Prod", "Staging"], askUser: true, ...card },
});
const render = (message: Message, transcript: Message[], pinned?: boolean) =>
  renderToStaticMarkup(createElement(AskUserRecord, { message, transcript, askerName: "Ada", pinned }));

describe("AskUserRecord", () => {
  it("records the question without inline choices while it waits", () => {
    const question = ask("q1");
    const markup = render(question, [question]);
    expect(markup).toContain("Ada asks");
    expect(markup).toContain("Prod or staging?");
    expect(markup).toContain("Waiting for your answer<");
    expect(markup).not.toContain("<button");
  });

  it("shows the first line of the reply, a dismissal, or a newer question", () => {
    const question = ask("q1");
    const reply: Message = { id: "u1", role: "user", kind: "text", at: 2, text: "Staging\nbecause the data is fresher" };
    expect(render(question, [question, reply])).toContain("Answered: Staging<");
    const dismissed = ask("q1", { dismissed: true });
    expect(render(dismissed, [dismissed])).toContain("Dismissed");
    expect(render(question, [question, ask("q2")])).toContain("Superseded by a newer question");
  });

  it("keeps an older waiting question's choices live, and closes it once asked again", () => {
    const older = ask("q1", { staysOpen: true });
    const newer = ask("q2", { staysOpen: true, subtitle: "Which branch?" });
    const markup = renderToStaticMarkup(createElement(AskUserRecord, { message: older, transcript: [older, newer], askerName: "Ada", onPick: () => {} }));
    expect(markup).toContain("Waiting for your answer<");
    expect(markup).toContain(">Staging</button>");
    expect(render(older, [older, ask("q3", { staysOpen: true })])).toContain("Asked again below");
  });

  it("greys a question its asker retired and keeps its choices live", () => {
    const older = ask("q1", { staysOpen: true });
    const newer = ask("q2", { staysOpen: true, subtitle: "Prod, staging or canary?", replaces: "Prod or staging?" });
    const replaced = renderToStaticMarkup(createElement(AskUserRecord, { message: older, transcript: [older, newer], askerName: "Ada", onPick: () => {} }));
    expect(replaced).toContain("Asked again below");
    expect(replaced).toContain(">Staging</button>");
    expect(replaced).toContain("opacity-70");
    const withdrawn = ask("q1", { staysOpen: true, withdrawn: true });
    const markup = renderToStaticMarkup(createElement(AskUserRecord, { message: withdrawn, transcript: [withdrawn], askerName: "Ada", onPick: () => {} }));
    expect(markup).toContain("Withdrawn<");
    expect(markup).toContain(">Staging</button>");
  });

  it("reads a card the bot closed as answered in chat, with no live choices", () => {
    const closed = ask("q1", { staysOpen: true, answered: "Answered in chat" });
    const transcript = [closed, ask("q2", { staysOpen: true, subtitle: "Which branch?" })];
    const markup = renderToStaticMarkup(createElement(AskUserRecord, { message: closed, transcript, askerName: "Ada", onPick: () => {} }));
    expect(markup).toContain("Answered in chat<");
    expect(markup).not.toContain("Answered: ");
    expect(markup).not.toContain("<button");
    applyLocale("ko");
    try {
      expect(render(closed, transcript)).toContain("채팅으로 답변함<");
    } finally {
      applyLocale("en");
    }
  });

  it("greys an answered or dismissed question and offers no choice to tap again", () => {
    const question = ask("q1");
    const reply: Message = { id: "u1", role: "user", kind: "text", at: 2, text: "Staging" };
    const dismissed = ask("q1", { dismissed: true });
    for (const [message, transcript] of [[question, [question, reply]], [dismissed, [dismissed]]] as const) {
      const markup = renderToStaticMarkup(createElement(AskUserRecord, { message, transcript: [...transcript], askerName: "Ada", onPick: () => {} }));
      expect(markup).toContain("opacity-70");
      expect(markup).not.toContain("<button");
    }
  });

  it("renders nothing while the composer pins the question", () => {
    const question = ask("q1");
    expect(render(question, [question], true)).toBe("");
  });

  it("keeps the full record once settled, even if still flagged pinned", () => {
    const question = ask("q1");
    const reply: Message = { id: "u1", role: "user", kind: "text", at: 2, text: "Staging" };
    expect(render(question, [question, reply], true)).toContain("Prod or staging?");
    const dismissed = ask("q1", { dismissed: true });
    expect(render(dismissed, [dismissed], true)).toContain("Prod or staging?");
  });

  it("keeps the full record when an approval hides the pin", () => {
    const question = ask("q1");
    const approval: Message = {
      id: "approval-1",
      role: "bot",
      kind: "options",
      at: 2,
      card: { title: "Approval needed", subtitle: "rm -rf build", options: ["Allow", "Deny"], requestId: "r1", tool: "Bash" },
    };
    const transcript = [question, approval];
    const markup = render(question, transcript, pinnedQuestion(transcript)?.id === question.id);
    expect(markup).toContain("Ada asks");
    expect(markup).toContain("Prod or staging?");
  });

  it("is never mistaken for the first-run quiz", () => {
    expect(isOnboardingCard(ask("q1"))).toBe(false);
    expect(isOnboardingCard({ ...ask("quiz"), card: { title: "Quiz", subtitle: "", options: ["Work"] } })).toBe(true);
  });
});
