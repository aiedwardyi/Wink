import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { RoutineRequestService, type RoutineRequestServiceOptions } from "../../server/routine-requests";
import { applyLocale } from "@/lib/i18n";
import { ApprovalCard } from "./ApprovalCard";
import { PendingApprovalPanel, pendingApprovals, spokenApprovalPrompt, type Pending } from "./PendingApproval";
import type { Message } from "@/state/store";

const routineRequest = {
  version: 1 as const,
  requestId: "routine-request",
  botId: "bot-1",
  threadId: "thread-1",
  createdAt: 1,
};

const createRoutineOperation = {
  action: "create" as const,
  routine: {
    name: "Backlog review",
    instructions: "Review every item in the backlog.",
    schedule: { type: "daily" as const, time: "09:00", weekdays: [1, 2, 3, 4, 5] },
    runOn: "maus" as const,
    durationMinutes: 30,
  },
};

describe("the whole command", () => {
  const ask = (card: Partial<NonNullable<Message["card"]>>): Message => ({
    id: "ask", role: "bot", kind: "options", at: 1,
    card: { title: "Approval needed", subtitle: "git status", options: ["Allow", "Deny"], requestId: "r1", tool: "Bash", ...card },
  });
  const boxes = (message: Message) => [
    renderToStaticMarkup(createElement(ApprovalCard, { message })),
    renderToStaticMarkup(createElement(PendingApprovalPanel, { pending: pendingApprovals([message])[0]!, count: 1, index: 0 })),
  ];

  it("is in both boxes, to its last word", () => {
    const full = `git status ${"--short ".repeat(70)}; made-up-tail`;
    for (const box of boxes(ask({ subtitle: full.slice(0, 200), full }))) expect(box).toContain("made-up-tail");
  });

  it("says in the box how many characters are not shown", () => {
    for (const box of boxes(ask({ full: "x".repeat(20_000), fullHidden: 5_000 }))) expect(box).toContain("5,000 more characters are not shown.");
  });

  it("draws the line about them between the two ends, with the blanks among them", () => {
    const [head, tail] = ["a".repeat(10_000), `${"z".repeat(9_980)}; made-up-tail`];
    for (const box of boxes(ask({ full: head + tail, fullHidden: 5_000, fullCut: { at: 10_000, lines: 4_000, spaces: 300 } }))) {
      const [before, after] = box.split("5,000 more characters are not shown.");
      expect(before).toContain(head);
      expect(before).not.toContain("z".repeat(100));
      expect(after).toMatch(/4,000 line breaks.*300 blank spaces.*z{9980}; made-up-tail/s);
    }
  });

  it.each([
    ["spaces", " ".repeat(300), "300 blank spaces"],
    ["line breaks", "\n".repeat(40), "40 line breaks"],
    ["line breaks with spaces between", " \n".repeat(40), "40 line breaks"],
    ["blanks that are not spaces", "\u3164".repeat(300), "300 blank spaces"],
  ])("names a long run of %s and keeps what follows beside it", (_kind, run, words) => {
    for (const box of boxes(ask({ full: `git status${run}; made-up-tail` }))) {
      expect(box).toContain(words);
      expect(box).not.toContain(run);
      expect(box).toContain("; made-up-tail");
    }
  });

  it("leaves an ordinary command's own spacing alone", () => {
    const full = "for f in a b; do\n    echo $f\n\n    ls\ndone";
    for (const box of boxes(ask({ full }))) {
      expect(box).toContain(full);
      expect(box).not.toContain("data-blank-run");
    }
  });

  it("draws a card saved before as it was", () => {
    const subtitle = `git status${" ".repeat(300)}; made-up-tail`;
    for (const box of boxes(ask({ subtitle }))) {
      expect(box).toContain(subtitle);
      expect(box).not.toContain("data-blank-run");
    }
  });

  it("reads the short line aloud and says how much more is on screen", () => {
    const full = `git status ${"--short ".repeat(70)}`;
    const [long] = pendingApprovals([ask({ subtitle: full.slice(0, 200), full })]);
    expect(spokenApprovalPrompt(long!, "Mochi")).toContain(`${full.length - 200} more characters are on screen`);
    const [cut] = pendingApprovals([ask({ subtitle: full.slice(0, 200), full, fullHidden: 5_000 })]);
    expect(spokenApprovalPrompt(cut!, "Mochi")).toContain(` ${full.length - 200} more characters are on screen`);
    const [short] = pendingApprovals([ask({ full: "git status" })]);
    expect(spokenApprovalPrompt(short!, "Mochi")).toBe("Mochi wants to Bash. git status. Should I allow it?");
  });
});

describe("ApprovalCard routine proposals", () => {
  it("describes a chat-created routine as scheduling rather than a raw tool call", () => {
    const message: Message = {
      id: "routine-card",
      role: "bot",
      kind: "options",
      at: 1,
      card: {
        title: "Confirm routine",
        subtitle: "Weekdays at 09:00",
        options: ["Confirm", "Cancel"],
        requestId: "routine-request",
        tool: "schedule_routine",
        routineRequest: { ...routineRequest, operation: createRoutineOperation },
      },
    };

    const markup = renderToStaticMarkup(createElement(ApprovalCard, { message }));
    expect(markup).toContain("Wants to schedule an alarm");
    expect(markup).toContain("Weekdays at 09:00");
    expect(markup).not.toContain("schedule_routine");
    expect(markup).not.toContain("manage_routine");

    const panel = renderToStaticMarkup(
      createElement(PendingApprovalPanel, { pending: pendingApprovals([message])[0]!, count: 1, index: 0 }),
    );
    expect(panel).toContain("Confirm this alarm");
    expect(panel).not.toContain("schedule_routine");
    expect(panel).not.toContain("manage_routine");
  });

  it("never shows manage_routine on change cards or pending panels", () => {
    const message: Message = {
      id: "routine-change-card",
      role: "bot",
      kind: "options",
      at: 1,
      card: {
        title: "Update “Backlog review”?",
        subtitle: "Action: Update routine\nName: Backlog review",
        options: ["Confirm", "Cancel"],
        requestId: "routine-change",
        tool: "manage_routine",
        routineRequest: {
          ...routineRequest,
          requestId: "routine-change",
          operation: { action: "update", routineId: "routine-1", expectedUpdatedAt: 1, changes: { name: "Backlog review" } },
        },
      },
    };
    const card = renderToStaticMarkup(createElement(ApprovalCard, { message }));
    const panel = renderToStaticMarkup(
      createElement(PendingApprovalPanel, { pending: pendingApprovals([message])[0]!, count: 1, index: 0 }),
    );
    expect(card).not.toContain("manage_routine");
    expect(card).not.toContain("schedule_routine");
    expect(panel).not.toContain("manage_routine");
    expect(panel).not.toContain("schedule_routine");
  });

  it("calls the stored action an alarm and leaves the instructions as written", () => {
    const card = {
      title: "Schedule “Backlog”?", subtitle: "Action: Create routine\nName: Backlog\n\nInstructions:\nAction: check my routine", options: ["Confirm", "Cancel"], requestId: "routine-request", tool: "schedule_routine",
      routineRequest: { ...routineRequest, operation: createRoutineOperation },
    };
    const markup = renderToStaticMarkup(createElement(ApprovalCard, { message: { id: "card", role: "bot", kind: "options", at: 1, card } }));
    expect(markup).toContain("Action: Create alarm\nName: Backlog\n\nInstructions:\nAction: check my routine");
  });

  it.each([
    ["en", ["Every minute", "Every 45 minutes", "Every hour", "Every 2 hours · Mon, Fri"]],
    ["ko", ["1분마다", "45분마다", "1시간마다", "2시간마다 · 월, 금"]],
  ] as const)("says how often an interval runs as Alarms does in %s, also in a card that only renames it", async (locale, words) => {
    const every = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
    const instructions = "Action: x\nName: x\nSchedule: Every 5 minutes";
    applyLocale(locale);
    try {
      for (const [i, [minutes, weekdays]] of ([[1, every], [45, every], [60, every], [120, ["monday", "friday"]]] as const).entries()) {
        const saved = { id: "11111111-1111-4111-8111-111111111111", name: "Check", prompt: instructions, runOn: "maus", enabled: true, updatedAt: 1, schedule: { type: "interval", minutes, weekdays: weekdays.map((day) => every.indexOf(day)) } };
        const cards: Message["card"][] = [];
        // SAFETY: a proposal only reads the alarms and writes its card.
        const service = new RoutineRequestService({
          routines: { listRoutines: () => [saved] },
          store: { appendMessage: (_: string, { card }: Message) => { cards.push(card); return { id: "card" }; } },
        } as unknown as RoutineRequestServiceOptions);
        const owner = { botId: "bot-1", threadId: "thread-1" };
        await service.propose({ ...owner, proposal: { action: "create", routine: { name: "Check", instructions, schedule: { type: "interval", minutes, weekdays: [...weekdays] } } } });
        await service.propose({ ...owner, proposal: { action: "update", routineId: "11111111-1111-4111-8111-111111111111", changes: { name: "Look" } } });
        for (const card of cards) {
          const markup = renderToStaticMarkup(createElement(ApprovalCard, { message: { id: "card", role: "bot", kind: "options", at: 1, card } }));
          expect(markup).toContain(locale === "en" ? `\nSchedule: ${words[i]}\nNext run: ` : `\n일정: ${words[i]}\n다음 실행: `);
          expect(markup).toContain(instructions);
        }
        expect(cards).toHaveLength(2);
      }
    } finally {
      applyLocale("en");
    }
  });

  it.each([["opened", 0], ["checks", 1], ["comment", 1]] as const)("says what this PC's own GitHub account starts in a card for %s", (event, lines) => {
    const card = {
      title: "Confirm routine", subtitle: "On the next matching event", options: ["Confirm", "Cancel"], requestId: "routine-request", tool: "schedule_routine",
      routineRequest: { ...routineRequest, operation: { ...createRoutineOperation, routine: { ...createRoutineOperation.routine, schedule: { type: "github" as const, repo: "org/app", event } } } },
    };
    const markup = renderToStaticMarkup(createElement(ApprovalCard, { message: { id: "card", role: "bot", kind: "options", at: 1, card } }));
    expect(markup.split("GitHub account don&#x27;t start it")).toHaveLength(lines + 1);
  });

  it("records the exact routine action after confirmation", () => {
    const message: Message = {
      id: "routine-delete-card",
      role: "bot",
      kind: "options",
      at: 1,
      card: {
        title: "Delete “Daily inbox”?",
        subtitle: "Delete “Daily inbox”?\nWhen: Weekdays at 09:00",
        options: ["Confirm", "Cancel"],
        answered: "allow",
        requestId: "routine-request",
        tool: "manage_routine",
        routineRequest: {
          ...routineRequest,
          operation: { action: "delete", routineId: "routine-1", expectedUpdatedAt: 1 },
        },
      },
    };

    const markup = renderToStaticMarkup(createElement(ApprovalCard, { message }));
    expect(markup).toContain("Delete “Daily inbox”?");
    expect(markup).toContain("Alarm deleted");
  });

  it("does not imply a run-now request has already started", () => {
    const message: Message = {
      id: "routine-run-card",
      role: "bot",
      kind: "options",
      at: 1,
      card: {
        title: "Run now “Daily inbox”?",
        subtitle: "Action: Run routine now\nName: Daily inbox",
        options: ["Confirm", "Cancel"],
        answered: "allow",
        requestId: "routine-request",
        tool: "manage_routine",
        routineRequest: {
          ...routineRequest,
          operation: { action: "run_now", routineId: "routine-1", expectedUpdatedAt: 1 },
        },
      },
    };

    const markup = renderToStaticMarkup(createElement(ApprovalCard, { message }));
    expect(markup).toContain("Alarm run queued");
    expect(markup).not.toContain("Alarm started");
  });

  it("speaks a routine's concise title instead of narrating all instructions", () => {
    const instructions = "Review every item in the backlog. ".repeat(500);
    const message: Message = {
      id: "routine-voice-card",
      role: "bot",
      kind: "options",
      at: 1,
      card: {
        title: "Schedule routine “Backlog review”?",
        subtitle: `Action: Create routine\n\nInstructions:\n${instructions}`,
        options: ["Confirm", "Cancel"],
        requestId: "routine-request",
        tool: "schedule_routine",
        routineRequest: { ...routineRequest, operation: createRoutineOperation },
      },
    };
    const pending: Pending = {
      message,
      requestId: "routine-request",
      tool: "schedule_routine",
      detail: message.card!.subtitle,
    };

    const spoken = spokenApprovalPrompt(pending, "Mochi");
    expect(spoken).toContain("Schedule routine “Backlog review”?");
    expect(spoken).toContain("Review the schedule and instructions on screen");
    expect(spoken).not.toContain("Review every item in the backlog");
    expect(spoken.length).toBeLessThan(200);
  });
});
