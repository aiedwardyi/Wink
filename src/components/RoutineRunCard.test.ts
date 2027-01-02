import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { applyLocale, translate } from "@/lib/i18n";
import type { RoutineRunCardData } from "../../shared/routine-run";
import type { Message } from "@/state/store";
import { hasRoutineExecutionTask, RoutineRunCard } from "./RoutineRunCard";

const escaped = (text: string) => renderToStaticMarkup(createElement(Fragment, null, text));
const failedLine = escaped(translate("en", "routine.card.failed", { reason: translate("en", "errors.unfinished", { bot: translate("en", "errors.bot") }) }));

function message(
  status: RoutineRunCardData["status"],
  patch: Partial<RoutineRunCardData> = {},
): Message {
  return {
    id: "routine-run-card",
    role: "bot",
    kind: "routine.run",
    at: 1,
    text: "Morning brief routine update",
    routineRun: {
      runId: "run-1",
      routineId: "routine-1",
      routineName: "Morning brief",
      status,
      executionThreadId: "execution-thread",
      ...patch,
    },
  };
}

const at = (hours: number, minutes: number) => new Date(2026, 9, 15, hours, minutes).getTime();

describe("RoutineRunCard", () => {
  afterEach(() => applyLocale("en"));

  it.each(["en", "ko"] as const)("names a missing model on the plan (%s)", locale => {
    applyLocale(locale);
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("failed", { usageLimit: { driverKind: "codex", resetsAt: null, planModel: true } }),
      onOpen: vi.fn(),
    }));
    expect(markup).toContain(escaped(translate(locale, "chat.planModel")));
  });

  it("shows name, time and the instruction in one line with no Open run", () => {
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("completed", {
        executionThreadId: undefined,
        runOn: "maus",
        scheduledFor: at(20, 0),
        instruction: "Start a 25-minute study session:\npick up from list comprehensions.",
        summary: "Study time! Last session we stopped at list comprehensions.",
      }),
      ringing: true,
      onOpen: vi.fn(),
    }));

    expect(markup).toContain("Morning brief");
    expect(markup).toContain(">20:00<");
    expect(markup).toMatch(/class="[^"]*\btruncate\b[^"]*">Start a 25-minute study session: pick up from list comprehensions\.<\/div>/);
    expect(markup).toContain("Rang at 20:00");
    expect(markup).toContain("border-accent/40");
    expect(markup).not.toContain("Study time!");
    expect(markup).not.toContain("Open run");
  });

  it("renders nothing for a bot's own wake and still renders a user routine", () => {
    const wake = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("completed", { routineName: "Wake", wake: true, scheduledFor: at(21, 0) }),
    }));
    const routine = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("completed", { scheduledFor: at(21, 0) }),
    }));

    expect(wake).toBe("");
    expect(routine).toContain("Morning brief");
    expect(routine).toContain("Rang at 21:00");
  });

  it("still renders a peer's routine card in a room", () => {
    const peer = { ...message("completed", { executionThreadId: undefined, scheduledFor: at(7, 0) }), from: { botId: "peer", name: "Peer", color: "teal" as const } };
    expect(renderToStaticMarkup(createElement(RoutineRunCard, { message: peer }))).toContain("Morning brief");
  });

  it("shows a compact completion receipt and a path to the isolated run", () => {
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("completed", { scheduledFor: at(8, 0), summary: "The brief is ready with three follow-ups." }),
      onOpen: vi.fn(),
    }));

    expect(markup).toContain("Morning brief");
    expect(markup).toContain("Rang at 08:00");
    expect(markup).toContain("The brief is ready with three follow-ups.");
    expect(markup).toContain("Open run");
    expect(markup).toContain('aria-label="Morning brief: Rang at 08:00"');
  });

  it("settles a seen card to the answered look and keeps a failure visible", () => {
    const completed = renderToStaticMarkup(createElement(RoutineRunCard, { message: message("completed") }));
    expect(completed).toContain("border-hairline/30 opacity-70");
    expect(completed).not.toContain("border-accent/40");
    const failed = renderToStaticMarkup(createElement(RoutineRunCard, { message: message("failed", { error: "No engine" }) }));
    expect(failed.replace(/aria-label="[^"]*"/g, "")).toContain(failedLine);
  });

  it("makes a waiting question or approval an explicit Review action", () => {
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("waiting", { summary: "The routine needs an answer before it can continue." }),
      onOpen: vi.fn(),
    }));

    expect(markup).toContain("Needs a reply below");
    expect(markup).toContain("Review");
    expect(markup).toContain('aria-label="Review for Morning brief"');
  });

  it("keeps a verbose run error behind closed details", () => {
    const verbose = `Provider failed ${"trace-line ".repeat(100)}`;
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("failed", { error: verbose }),
      onOpen: vi.fn(),
    }));

    expect(markup).toContain(failedLine);
    expect(markup).toContain("<details");
    expect(markup).not.toContain("<details open");
    expect(markup).toContain(verbose);
  });

  it("keeps a concise text fallback visible for an incomplete or newer payload", () => {
    const legacy: Message = {
      id: "legacy-run",
      role: "bot",
      kind: "routine.run",
      at: 1,
      text: "Morning brief completed.",
    };

    const markup = renderToStaticMarkup(createElement(RoutineRunCard, { message: legacy }));
    expect(markup).toContain("Morning brief completed.");
  });

  it("does not offer a dead navigation action when the execution task is unavailable", () => {
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("missed", { executionThreadId: undefined, error: "Computer was offline." }),
      onOpen: vi.fn(),
    }));

    expect(markup).toContain("Missed");
    expect(markup).not.toContain("Open run");
  });

  it("labels a running cloud routine as running", () => {
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("running", { runOn: "cloud", scheduledFor: at(8, 0), startedAt: at(8, 1) }),
    }));

    expect(markup).toContain("Running on Cloud VM");
    expect(markup).not.toContain("Rang at");
  });

  it("tells the time of a card made before 1.0.184 from the card itself", () => {
    const old = (status: RoutineRunCardData["status"]): Message => ({
      ...message(status, { summary: "Done." }),
      at: at(7, 30),
    });
    const foot = (status: RoutineRunCardData["status"]) =>
      renderToStaticMarkup(createElement(RoutineRunCard, { message: old(status) }))
        .replace(/aria-label="[^"]*"/g, "");

    expect(foot("completed")).toContain("Rang at 07:30");
    expect(foot("missed")).toContain("Missed 07:30, this PC was off");
    applyLocale("ko");
    expect(foot("completed")).toContain("07:30에 울렸어요");
    expect(foot("missed")).toContain("07:30 알람을 놓쳤어요. PC가 꺼져 있었어요");
  });

  it("labels the run actions in Korean", () => {
    applyLocale("ko");
    const open = renderToStaticMarkup(createElement(RoutineRunCard, { message: message("completed"), onOpen: vi.fn() }));
    expect(open).toContain('aria-label="Morning brief 실행 보기"');
    expect(open).toContain("실행 보기<");
    const review = renderToStaticMarkup(createElement(RoutineRunCard, { message: message("waiting"), onOpen: vi.fn() }));
    expect(review).toContain('aria-label="Morning brief 확인하기"');
    expect(review).toContain("확인하기<");
    expect(`${open}${review}`).not.toMatch(/Open run|Review/);
  });

  it("recognizes only an execution thread still present in the owning bot's tasks", () => {
    const tasks = [{ threadId: "source-thread" }, { threadId: "execution-thread" }];

    expect(hasRoutineExecutionTask(tasks, "execution-thread")).toBe(true);
    expect(hasRoutineExecutionTask(tasks, "deleted-thread")).toBe(false);
    expect(hasRoutineExecutionTask(undefined, "execution-thread")).toBe(false);
  });
});
