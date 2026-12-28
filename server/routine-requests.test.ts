import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  RoutineRequestService,
  routineRequestFingerprint,
  type RoutineProposalInput,
  type RoutineRequestMessage,
  type RoutineRequestOptionCard,
  type RoutineRequestStore,
  type RoutineToolDefinitionInput,
} from "./routine-requests.ts";
import { RoutineManager, type RoutineManagerOptions } from "./routines.ts";
import { setWake } from "./self-wake.ts";
import type { JsonValue } from "./schema.ts";

class MemoryStore implements RoutineRequestStore {
  readonly threads = new Map<string, RoutineRequestMessage[]>();
  private sequence = 0;

  messagesFor(threadId: string): RoutineRequestMessage[] {
    return this.threads.get(threadId) ?? [];
  }

  optionRows(threadId: string): RoutineRequestMessage[] {
    return this.messagesFor(threadId);
  }

  appendMessage(
    threadId: string,
    message: { role: "bot"; kind: "options"; card: RoutineRequestOptionCard },
  ): RoutineRequestMessage {
    const stored = { id: `message-${++this.sequence}`, card: message.card };
    const messages = this.threads.get(threadId) ?? [];
    messages.push(stored);
    this.threads.set(threadId, messages);
    return stored;
  }

  patchMessage(
    threadId: string,
    messageId: string,
    patch: { card: RoutineRequestOptionCard },
  ): RoutineRequestMessage | null {
    const message = this.messagesFor(threadId).find((candidate) => candidate.id === messageId);
    if (!message) return null;
    message.card = patch.card;
    return message;
  }
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function harness(
  start = Date.parse("2026-08-28T10:00:00Z"),
  cloudReady?: () => Promise<{ ready: boolean; reason?: string }>,
  canPersist?: (
    botId: string,
    threadId: string,
  ) => { ok: true } | { ok: false; status: number; error: string },
) {
  const clock = { now: start };
  const dir = mkdtempSync(join(tmpdir(), "omb-routine-request-"));
  tempDirs.push(dir);
  const options: RoutineManagerOptions = {
    file: join(dir, "routines.json"),
    now: () => clock.now,
    botState: (botId) => (botId === "missing" ? "missing" : "busy"),
    createTask: () => null,
    startTurn: async () => {},
    startChatTurn: async () => {},
  };
  const routines = new RoutineManager(options);
  const store = new MemoryStore();
  const service = new RoutineRequestService({
    store,
    routines,
    now: () => clock.now,
    timeZone: () => "Asia/Kolkata",
    cloudReady,
    canPersist,
  });
  return { clock, routines, service, store, options };
}

function createProposal(overrides: Partial<RoutineToolDefinitionInput> = {}): RoutineProposalInput {
  return {
    action: "create",
    routine: {
      name: "Morning brief",
      instructions: "Summarize the overnight support queue.",
      schedule: { type: "weekly", time: "09:00", weekdays: ["monday", "wednesday"] },
      ...overrides,
    },
  };
}

function malformedProposal(value: JsonValue): RoutineProposalInput {
  // SAFETY: These values are deliberately malformed to exercise the runtime
  // Zod boundary; production callers receive the schema-derived type.
  return value as RoutineProposalInput;
}

function cardFingerprint(card: RoutineRequestOptionCard, messageId: string): string {
  if (!card.routineRequest) throw new Error("missing routine request payload");
  return routineRequestFingerprint(card.routineRequest, messageId);
}

describe("RoutineRequestService", () => {
  it.each(["opened", "checks", "comment"] as const)("confirms a GitHub %s start and resumes it without a clock", async (event) => {
    const { service, routines } = harness();
    const source = { botId: "bot-a", threadId: "thread-a" };
    const schedule = { type: "github", repo: "org/app", event } as const;
    const card = await service.propose({ ...source, proposal: createProposal({ schedule }) });
    expect(card.summary).toContain("org/app");
    expect(card.nextRunAt).toBeNull();
    expect(routines.listRoutines()).toHaveLength(0);
    service.resolve({ ...source, requestId: card.requestId, behavior: "allow" });
    const [routine] = routines.listRoutines();
    expect(routine.schedule).toEqual(schedule);
    routines.update(routine.id, { enabled: false });
    const resume = await service.propose({ ...source, proposal: { action: "resume", routineId: routine.id } });
    service.resolve({ ...source, requestId: resume.requestId, behavior: "allow" });
    expect(routines.listRoutines()[0].enabled).toBe(true);
  });

  it("keeps webhook instructions on a confirmed routine and its run after restart", async () => {
    const { service, store, options } = harness();
    const owner = { botId: "bot-a", threadId: "thread-a" };
    const card = await service.propose({ ...owner, proposal: createProposal(), webhook: true });
    expect(store.messagesFor(owner.threadId)[0]!.card!.routineRequest?.webhook).toBe(true);
    expect(service.resolve({ ...owner, requestId: card.requestId, behavior: "allow" }).state).toBe("applied");
    const reloaded = new RoutineManager(options);
    const routine = reloaded.listRoutines()[0]!;
    expect(routine.webhook).toBe(true);
    expect(reloaded.runNow(routine.id)?.webhook).toBe(true);
  });

  it("normalizes weekly input, scrubs hidden payload text, and creates a durable confirmation card", async () => {
    const { service, store, routines } = harness();
    const secret = "sk-proj-abcdefghijklmnopqrstuv";
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal({ instructions: `Use ${secret} to prepare the brief.` }),
    });

    expect(routines.listRoutines()).toHaveLength(0);
    expect(proposed.timeZone).toBe("Asia/Kolkata");
    expect(proposed.summary).toContain("Monday, Wednesday at 09:00 (Asia/Kolkata)");
    const card = store.messagesFor("thread-a")[0]!.card!;
    expect(card.requestId).toBe(proposed.requestId);
    expect(card.tool).toBe("schedule_routine");
    expect(card.options).toEqual(["Confirm", "Cancel"]);
    expect(card.routineRequest?.operation).toMatchObject({
      action: "create",
      routine: { schedule: { type: "daily", time: "09:00", weekdays: [1, 3] } },
    });
    expect(JSON.stringify(card)).not.toContain(secret);
    expect(JSON.stringify(card)).toContain("redacted");
  });

  it("canonicalizes receipt fingerprints and binds them to the card's conversation", async () => {
    const { service, store } = harness();
    await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal() });
    const messageId = store.messagesFor("thread-a")[0]!.id;
    const original = store.messagesFor("thread-a")[0]!.card!.routineRequest!;
    if (original.operation.action !== "create") throw new Error("Expected a create proposal");
    const routine = original.operation.routine;
    const reordered: typeof original = {
      operation: {
        routine: {
          ...(routine.durationMinutes !== undefined ? { durationMinutes: routine.durationMinutes } : {}),
          schedule: routine.schedule.type !== "daily"
            ? routine.schedule
            : { weekdays: [...routine.schedule.weekdays], time: routine.schedule.time, type: "daily" },
          instructions: routine.instructions,
          runOn: routine.runOn,
          name: routine.name,
        },
        action: "create",
      },
      createdAt: original.createdAt,
      threadId: original.threadId,
      botId: original.botId,
      requestId: original.requestId,
      version: 1,
    };

    expect(routineRequestFingerprint(reordered, messageId)).toBe(routineRequestFingerprint(original, messageId));
    expect(routineRequestFingerprint({ ...reordered, threadId: "thread-b" }, messageId))
      .not.toBe(routineRequestFingerprint(original, messageId));
    expect(routineRequestFingerprint(reordered, "another-message"))
      .not.toBe(routineRequestFingerprint(original, messageId));
  });

  it("shows the exact action, name, and complete executable instructions in the approval detail", async () => {
    const { service, store } = harness();
    const instructions = `BEGIN-${"work carefully. ".repeat(120)}-END`;
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal({ name: "Full fidelity brief", instructions }),
    });
    const message = store.messagesFor("thread-a")[0]!;
    const card = message.card!;
    card.held = "Temporary persistence error";

    expect(proposed.summary).toContain("Schedule “Full fidelity brief”");
    expect(proposed.summary).not.toContain(instructions);
    expect(proposed.detail).toBe(card.subtitle);
    expect(card.subtitle).toContain("Action: Create routine");
    expect(card.subtitle).toContain("Name: Full fidelity brief");
    expect(card.subtitle).toContain(`Instructions:\n${instructions}`);
    expect(card.subtitle).toContain("-END");
  });

  it("never returns an existing routine's credential-shaped text to the proposing bot", async () => {
    const { service, routines, store } = harness();
    const secret = "sk-proj-existingroutineabcdefghijkl";
    const nameSecret = "sk-proj-existingnameabcdefghijkl";
    const routine = routines.create({
      botId: "bot-a",
      name: `Existing ${nameSecret}`,
      prompt: `Use ${secret} and then prepare the brief.`,
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "run_now", routineId: routine.id },
    });

    expect(proposed.detail).not.toContain(secret);
    expect(proposed.title).not.toContain(nameSecret);
    expect(proposed.summary).not.toContain(nameSecret);
    expect(proposed.detail).not.toContain(nameSecret);
    expect(proposed.detail).toContain("redacted");
    expect(JSON.stringify(store.messagesFor("thread-a")[0]!.card)).not.toContain(secret);
    expect(JSON.stringify(store.messagesFor("thread-a")[0]!.card)).not.toContain(nameSecret);
  });

  it("rejects ambiguous, invalid, and stale one-time schedules", async () => {
    const { service, clock } = harness();
    const proposal = (at: string) =>
      service.propose({
        botId: "bot-a",
        threadId: "thread-a",
        proposal: createProposal({ schedule: { type: "once", at } }),
      });

    await expect(proposal("2026-08-29T09:00:00")).rejects.toThrow(/explicit timezone offset/);
    await expect(proposal("not-a-date")).rejects.toThrow(/explicit timezone offset/);
    await expect(proposal("2026-02-30T09:00:00Z")).rejects.toThrow(/valid RFC3339/);
    await expect(proposal(new Date(clock.now - 1).toISOString())).rejects.toThrow(/future/);
    await expect(
      service.propose({
        botId: "bot-a",
        threadId: "thread-a",
        proposal: createProposal({ durationMinutes: 0 }),
      }),
    ).rejects.toThrow(/whole number of minutes/);
    await expect(
      service.propose({
        botId: "bot-a",
        threadId: "thread-a",
        proposal: malformedProposal({
          action: "create",
          routine: {
            name: "Morning brief",
            instructions: "Do it",
            schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] },
            surprise: true,
          },
        }),
      }),
    ).rejects.toThrow(/Unrecognized key.*surprise/);
    await expect(
      service.propose({
        botId: "bot-a",
        threadId: "thread-a",
        proposal: malformedProposal({
          action: "create",
          routine: {
            name: "Morning brief",
            instructions: "Do it",
            schedule: { type: "weekly", time: "09:00", weekdays: ["monday"], timezone: "UTC" },
          },
        }),
      }),
    ).rejects.toThrow(/Unrecognized key.*timezone/);
    await expect(
      service.propose({
        botId: "bot-a",
        threadId: "thread-a",
        proposal: createProposal({ name: `${"n".repeat(64)} token=abcdefgh` }),
      }),
    ).rejects.toThrow(/80 characters or fewer after credentials are removed/);
    const secretPrefix = "token=abcdefgh ";
    const secretAtLimit = `${secretPrefix}${"x".repeat(20_000 - secretPrefix.length)}`;
    await expect(
      service.propose({
        botId: "bot-a",
        threadId: "thread-a",
        proposal: createProposal({ instructions: secretAtLimit }),
      }),
    ).rejects.toThrow(/20,000 characters or fewer after credentials are removed/);
  });

  it("creates and updates routines with any whole-minute duration", async () => {
    const { service, routines } = harness();
    const confirm = async (proposal: RoutineProposalInput) => {
      const card = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal });
      expect(service.resolve({ botId: "bot-a", threadId: "thread-a", requestId: card.requestId, behavior: "allow" }).state).toBe("applied");
    };

    await confirm(createProposal({ durationMinutes: 5 }));
    expect(routines.listRoutines()[0]!.durationMinutes).toBe(5);
    await confirm({ action: "update", routineId: routines.listRoutines()[0]!.id, changes: { durationMinutes: 600 } });
    expect(routines.listRoutines()[0]!.durationMinutes).toBe(600);
  });

  it("sets no default time limit when a proposed routine omits durationMinutes", async () => {
    const { service, routines } = harness();
    const card = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal() });
    expect(card.summary).not.toContain("30 min");
    expect(card.detail).not.toContain("Maximum duration");
    expect(service.resolve({ botId: "bot-a", threadId: "thread-a", requestId: card.requestId, behavior: "allow" }).state).toBe("applied");
    expect(routines.listRoutines()[0]!.durationMinutes).toBeUndefined();
  });

  it("expires the confirmed maximum once and starts the queued self-wake on the same sweep", async () => {
    const { service, routines, clock, options } = harness();
    const owner = { botId: "bot-a", threadId: "thread-a" };
    const started: string[] = [];
    const interrupted: string[] = [];
    let busy = false;
    options.botState = () => busy ? "busy" : "ready";
    options.startChatTurn = async (run) => { started.push(run.routineId); busy = true; };
    options.interruptTurn = async (_, threadId) => { interrupted.push(threadId); busy = false; };
    const at = clock.now + 120_000;
    const card = await service.propose({ ...owner, proposal: createProposal({
      durationMinutes: 15, schedule: { type: "once", at: new Date(at).toISOString() },
    }) });
    expect(card.detail).toContain("Maximum duration: 15 minutes");
    expect(service.resolve({ ...owner, requestId: card.requestId, behavior: "allow" }).state).toBe("applied");
    const id = routines.listRoutines()[0]!.id;
    const wake = setWake(routines, { ...owner, at: new Date(at + 60_000).toISOString(), note: "Follow up" }, clock.now);
    if (!wake.ok) throw new Error(wake.error);

    clock.now = at;
    await routines.tick();
    routines.update(id, { durationMinutes: 60 });
    const deadline = at + 15 * 60_000;
    clock.now = deadline - 1;
    await routines.tick();
    expect(started).toEqual([id]);
    expect(routines.listRuns()[0]).toMatchObject({ routineId: wake.id, status: "queued" });
    clock.now = deadline;
    await routines.tick();
    expect(started).toEqual([id, wake.id]);
    clock.now += 60_000;
    await routines.tick();
    expect(interrupted).toEqual([owner.threadId]);
    expect(started).toEqual([id, wake.id]);
    expect(routines.listRuns()).toMatchObject([
      { routineId: wake.id, status: "running" },
      { routineId: id, durationMinutes: 15, status: "cancelled", finishedAt: deadline },
    ]);
  });

  it("refuses a cloud routine before creating a card when cloud execution is not ready", async () => {
    const { service, store } = harness(undefined, async () => ({
      ready: false,
      reason: "Connect or provision a cloud computer first.",
    }));

    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal({ runOn: "cloud" }),
    })).rejects.toThrow(/Connect or provision/);
    expect(store.messagesFor("thread-a")).toHaveLength(0);
  });

  it("checks effective cloud destinations while allowing safe moves away and non-running actions", async () => {
    let checks = 0;
    const { service, routines, store } = harness(undefined, async () => {
      checks += 1;
      return { ready: false, reason: "Cloud is offline" };
    });
    const routine = routines.create({
      botId: "bot-a",
      name: "Cloud routine",
      prompt: "Use the cloud computer",
      runOn: "cloud",
      enabled: false,
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });

    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { name: "Still cloud" } },
    })).rejects.toThrow(/Cloud is offline/);
    expect(checks).toBe(1);

    await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { runOn: "maus" } },
    });
    await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "pause", routineId: routine.id },
    });
    await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "delete", routineId: routine.id },
    });
    expect(checks).toBe(1);
    expect(store.messagesFor("thread-a")).toHaveLength(3);
  });

  it("does not persist a stale card when a routine changes during cloud readiness", async () => {
    let mutateDuringCheck = () => {};
    const { service, routines, store } = harness(undefined, async () => {
      mutateDuringCheck();
      return { ready: true };
    });
    const routine = routines.create({
      botId: "bot-a",
      name: "Cloud routine",
      prompt: "Original instructions",
      runOn: "cloud",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    mutateDuringCheck = () => {
      routines.update(routine.id, { prompt: "Changed while checking Cloud" });
    };

    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "run_now", routineId: routine.id },
    })).rejects.toThrow(/changed after this confirmation card/);
    expect(store.messagesFor("thread-a")).toHaveLength(0);
  });

  it("revalidates conversation ownership after an asynchronous cloud check", async () => {
    let finishCloudCheck!: (value: { ready: boolean }) => void;
    const cloudCheck = new Promise<{ ready: boolean }>((resolve) => {
      finishCloudCheck = resolve;
    });
    let ownsConversation = true;
    const { service, store } = harness(
      undefined,
      () => cloudCheck,
      () => ownsConversation
        ? { ok: true }
        : { ok: false, status: 403, error: "source conversation does not belong to sender" },
    );

    const proposal = service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal({ runOn: "cloud" }),
    });
    ownsConversation = false;
    finishCloudCheck({ ready: true });

    await expect(proposal).rejects.toMatchObject({ status: 403 });
    expect(store.messagesFor("thread-a")).toHaveLength(0);
  });

  it("denies without changing the scheduler and claims duplicate answers", async () => {
    const { service, routines, store } = harness();
    const proposal = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal() });

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "answer",
    })).toMatchObject({ claimed: true, state: "invalid" });
    expect(store.messagesFor("thread-a")[0]!.card!.answered).toBeUndefined();

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "deny",
    })).toEqual({ claimed: true, state: "denied" });
    expect(routines.listRoutines()).toHaveLength(0);
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    })).toEqual({ claimed: true, state: "already_settled", behavior: "deny" });
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: "provider-request",
      behavior: "allow",
    })).toEqual({ claimed: false, state: "not_found" });
  });

  it("makes a routine that runs every few minutes or hours", async () => {
    const { service, routines, store, clock } = harness();
    const weekdays = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
    for (const [minutes, days, words] of [
      [60, weekdays, "Every hour"],
      [120, weekdays, "Every 2 hours"],
      [1, weekdays, "Every minute"],
      [90, ["friday", "monday"], "Every 90 minutes on Monday, Friday"],
    ] as const) {
      const proposal = createProposal({ schedule: { type: "interval", minutes, weekdays: [...days] } });
      expect((await service.propose({ botId: "bot-a", threadId: "thread-a", atOnce: true, proposal })).applied).toBe(true);
      expect(store.messagesFor("thread-a").at(-1)!.card!.subtitle).toContain(`Schedule: ${words}\n`);
      expect(routines.listRoutines()).toContainEqual(expect.objectContaining({
        nextRunAt: clock.now + minutes * 60_000,
        schedule: { type: "interval", minutes, weekdays: days.length === 7 ? [0, 1, 2, 3, 4, 5, 6] : [1, 5] },
      }));
    }
    await expect(service.propose({
      botId: "bot-a", threadId: "thread-a", proposal: createProposal({ schedule: { type: "interval", minutes: 0.5, weekdays } }),
    })).rejects.toThrow("whole number of minutes");
  });

  it("says the first run that was saved when Confirm comes minutes after the ask", async () => {
    const { service, routines, store, clock } = harness();
    const owner = { botId: "bot-a", threadId: "thread-a" };
    const weekdays = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
    // An alarm rings by this PC's clock, the card is written in the harness's zone.
    const time = new Date(clock.now + 3 * 60_000).toTimeString().slice(0, 5);
    for (const [schedule, asked, saved] of [
      [{ type: "interval", minutes: 5, weekdays }, "3:35 PM", "3:37 PM"],
      [{ type: "weekly", time, weekdays }, "Aug 28, 2026, 3:33 PM", "Aug 29, 2026, 3:33 PM"],
    ] as const) {
      const card = await service.propose({ ...owner, proposal: createProposal({ schedule: { ...schedule, weekdays: [...weekdays] } }) });
      expect(card.detail).toMatch(new RegExp(`^Next run: .*${asked}$`, "m"));
      clock.now += 2 * 60_000;
      service.resolve({ ...owner, requestId: card.requestId, behavior: "allow" });
      expect(store.messagesFor("thread-a").at(-1)!.card!.subtitle).toMatch(new RegExp(`^Next run: .*${saved}$`, "m"));
      expect(routines.listRoutines()).toHaveLength(1);
      routines.remove(routines.listRoutines()[0]!.id);
    }
  });

  it.each([
    ["update", { action: "update", changes: { name: "Evening brief" } }, "3:35 PM", "3:37 PM"],
    ["run_now", { action: "run_now" }, "3:30 PM", "3:32 PM"],
  ] as const)("says when it really rings after a late Confirm (%s)", async (_action, proposal, asked, saved) => {
    const { service, routines, store, clock } = harness();
    const owner = { botId: "bot-a", threadId: "thread-a" };
    const routine = routines.create({ botId: "bot-a", name: "Morning brief", prompt: "Next run: read this line", schedule: { type: "interval", minutes: 5, weekdays: [0, 1, 2, 3, 4, 5, 6] } });
    const card = await service.propose({ ...owner, proposal: { ...proposal, routineId: routine.id } });
    expect(card.detail).toMatch(new RegExp(`^Next run: .*${asked}$`, "m"));
    clock.now += 2 * 60_000;
    service.resolve({ ...owner, requestId: card.requestId, behavior: "allow" });
    const { subtitle } = store.messagesFor("thread-a").at(-1)!.card!;
    expect(subtitle).toMatch(new RegExp(`^Next run: .*${saved}$`, "m"));
    expect(subtitle).toContain("\nNext run: read this line");
  });

  it("does the person's own ask at once, but never a deletion", async () => {
    const { service, routines, store } = harness();
    const source = { botId: "bot-a", threadId: "thread-a", atOnce: true };
    expect((await service.propose({ ...source, proposal: createProposal() })).applied).toBe(true);
    const [routine] = routines.listRoutines();
    expect(store.messagesFor("thread-a")[0]!.card).toMatchObject({ answered: "allow", routineRequest: { atOnce: true, resultId: routine!.id } });

    for (const action of ["pause", "resume", "run_now"] as const) {
      expect((await service.propose({ ...source, proposal: { action, routineId: routine!.id } })).applied, action).toBe(true);
    }
    expect((await service.propose({ ...source, proposal: { action: "update", routineId: routine!.id, changes: { name: "Noon brief" } } })).applied).toBe(true);
    expect(routines.listRoutines()[0]).toMatchObject({ name: "Noon brief", enabled: true });
    expect(routines.listRuns()).toHaveLength(1);

    expect((await service.propose({ ...source, proposal: { action: "delete", routineId: routine!.id } })).applied).toBeUndefined();
    expect(routines.listRoutines()).toHaveLength(1);
    expect(store.messagesFor("thread-a").at(-1)!.card!.answered).toBeUndefined();
  });

  it("creates only after confirmation, pins ownership, and is durable-idempotent", async () => {
    const { service, routines, store, clock } = harness();
    const proposal = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal() });

    // Model a crash after routines.json was atomically written but before the
    // transcript card was settled.
    const message = store.messagesFor("thread-a")[0]!;
    const card = message.card!;
    const committed = routines.create({
      botId: "bot-a",
      name: "Morning brief",
      prompt: "Summarize the overnight support queue.",
      runOn: "maus",
      enabled: true,
      schedule: { type: "daily", time: "09:00", weekdays: [1, 3] },
    }, {
      requestId: proposal.requestId,
      messageId: message.id,
      botId: "bot-a",
      threadId: "thread-a",
      action: "create",
      fingerprintVersion: 1,
      fingerprint: cardFingerprint(card, message.id),
    });
    const receipt = routines.routineRequestReceipt(proposal.requestId);
    expect(receipt?.resultId).toBe(committed.id);
    clock.now += 60_000;

    const first = service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    });
    expect(first).toMatchObject({ claimed: true, state: "applied", action: "create" });
    if (first.state !== "applied") throw new Error("Expected the routine to be applied");
    expect(routines.listRoutines()).toMatchObject([{
      botId: "bot-a",
      name: "Morning brief",
      enabled: true,
      sourceThreadId: "thread-a",
    }]);
    expect(routines.routineRequestReceipt(proposal.requestId)).toBeNull();
    expect(store.messagesFor("thread-a")[0]!.card).toMatchObject({
      held: undefined,
      routineRequest: { appliedAt: receipt?.appliedAt },
    });

    // Once the durable card is settled, duplicate clicks are claimed by the
    // card itself and the compact recovery receipt can be removed.
    const second = service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    });
    expect(second).toMatchObject({ claimed: true, state: "already_settled", behavior: "allow" });
    expect(routines.listRoutines()).toHaveLength(1);

    expect(service.resolve({
      botId: "bot-b",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 403 });
  });

  it("refuses a card that is not this chat's own, also when this PC knows its bots", async () => {
    const { service, routines, store } = harness();
    // The names of the bots on this PC; "elsewhere" is an id from the person's other PC.
    Object.assign(store, { bot: (id: string) => (["bot-a", "bot-b"].includes(id) ? { id } : null) });
    const routine = routines.create({ botId: "bot-a", name: "Old", prompt: "Old", schedule: { type: "daily", time: "10:00", weekdays: [1] }, durationMinutes: 30 });
    const press = async (botId: string, proposal: RoutineProposalInput, patch: (message: RoutineRequestMessage) => void = () => {}) => {
      const { requestId } = await service.propose({ botId, threadId: "thread-a", proposal });
      patch(store.messagesFor("thread-a").find((message) => message.card?.requestId === requestId)!);
      return service.resolve({ botId: "bot-a", threadId: "thread-a", requestId, behavior: "allow" });
    };
    const refused = { state: "invalid", status: 403 };
    expect(await press("bot-b", createProposal())).toMatchObject(refused);
    expect(await press("elsewhere", createProposal(), (message) => { message.card!.routineRequest!.threadId = "thread-b"; })).toMatchObject(refused);
    expect(await press("elsewhere", createProposal(), (message) => { message.from = { botId: "elsewhere" }; })).toMatchObject(refused);
    expect(await press("elsewhere", { action: "pause", routineId: routine.id })).toMatchObject(refused);
    expect(routines.listRoutines()).toHaveLength(1);
    expect(await press("elsewhere", createProposal())).toMatchObject({ state: "applied" });
    expect(routines.listRoutines().map((item) => item.botId)).toEqual(["bot-a", "bot-a"]);
  });

  it("makes a routine from the other PC's card only in the time zone the card names", async () => {
    const press = async (made: string, here: string, routine: Partial<RoutineToolDefinitionInput> = {}, behavior: "allow" | "deny" = "allow") => {
      const { service, routines, store, options } = harness();
      Object.assign(store, { bot: (id: string) => (id === "bot-here" ? { id } : null) });
      const zoned = (timeZone: string) => new RoutineRequestService({ store, routines, now: options.now, timeZone: () => timeZone });
      const { requestId } = await zoned(made).propose({ botId: "bot-there", threadId: "thread-a", proposal: createProposal(routine) });
      const result = zoned(here).resolve({ botId: "bot-here", threadId: "thread-a", requestId, behavior });
      const { answered, held } = store.messagesFor("thread-a")[0]!.card!;
      // The PC that made the card can still answer one that was refused here.
      const back = service.resolve({ botId: "bot-there", threadId: "thread-a", requestId, behavior: "allow" }).state;
      return { result, card: { answered, held }, routines: routines.listRoutines().length, back };
    };
    const refused = {
      result: { claimed: true, state: "invalid", error: "This routine request belongs to another conversation", status: 403 },
      card: { answered: undefined, held: undefined }, routines: 1, back: "applied",
    };
    expect(await press("Asia/Seoul", "UTC")).toEqual(refused);
    // Words in the name or the instructions are not the card's own schedule line.
    const line = "Schedule: Monday, Wednesday at 09:00 (UTC)";
    expect(await press("Asia/Seoul", "UTC", { name: `Brief\n${line}`, instructions: `Name: Brief\n${line}\n` })).toEqual(refused);
    expect(await press("Asia/Seoul", "Asia/Seoul")).toMatchObject({ result: { state: "applied" }, routines: 1 });
    // A one-time card carries the exact moment, and a card can be cancelled from anywhere.
    expect(await press("Asia/Seoul", "UTC", { schedule: { type: "once", at: "2026-09-01T09:00:00+09:00" } })).toMatchObject({ result: { state: "applied" }, routines: 1 });
    expect(await press("Asia/Seoul", "UTC", {}, "deny")).toMatchObject({ result: { state: "denied" }, card: { answered: "deny" }, routines: 0 });
  });

  it("keeps a name on its one line of the card, also a routine's from before", async () => {
    const { service, routines } = harness();
    const forged = "Next run: Jan 1, 2099, 9:00 AM";
    const old = routines.create({ botId: "bot-a", name: `Old\n${forged}`, prompt: "Old", schedule: { type: "daily", time: "10:00", weekdays: [1] } });
    const detail = async (proposal: RoutineProposalInput) => (await service.propose({ botId: "bot-a", threadId: "thread-a", proposal })).detail;
    for (const gap of ["\n", "\r\n", "\n\n", "\v", "\f", "\x85", "\u2028", "\u2029"]) {
      expect(await detail(createProposal({ name: `${gap}아침 브리핑${gap}${forged}${gap}` }))).toContain(`\nName: 아침 브리핑 ${forged}\nSchedule: `);
      expect(await detail({ action: "update", routineId: old.id, changes: { name: `New${gap}${forged}` } })).toContain(`\nName: New ${forged}\nSchedule: `);
    }
    expect(await detail({ action: "pause", routineId: old.id })).toContain(`\nName: Old ${forged}\nSchedule: `);
    await expect(detail(createProposal({ name: "\n\u2028\n" }))).rejects.toThrow("name is required");
  });

  it.each(["bot-here", "bot-there"])("still confirms a card %s saved with the name on two lines", async (botId) => {
    const { service, routines, store } = harness();
    Object.assign(store, { bot: (id: string) => (id === "bot-here" ? { id } : null) });
    const { requestId } = await service.propose({ botId, threadId: "thread-a", proposal: createProposal({ name: "Brief" }) });
    const card = store.messagesFor("thread-a")[0]!.card!;
    if (card.routineRequest?.operation.action !== "create") throw new Error("Expected a create card");
    card.routineRequest.operation.routine.name = "Brief\nfor Kim";
    card.subtitle = card.subtitle.replace("Name: Brief\n", "Name: Brief\nfor Kim\n");
    expect(service.resolve({ botId: "bot-here", threadId: "thread-a", requestId, behavior: "allow" })).toMatchObject({ state: "applied" });
    expect(routines.listRoutines()).toHaveLength(1);
  });

  it("lets any of the user's bots update, pause, run and delete another bot's routine", async () => {
    const { service, routines } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Old name",
      prompt: "Old instructions",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
      durationMinutes: 30,
    });
    const apply = async (proposal: RoutineProposalInput) => {
      const card = await service.propose({ botId: "bot-b", threadId: "thread-b", proposal });
      expect(service.resolve({ botId: "bot-b", threadId: "thread-b", requestId: card.requestId, behavior: "allow" }).state).toBe("applied");
    };

    await apply({ action: "update", routineId: routine.id, changes: { name: "New name" } });
    expect(routines.listRoutines()[0]).toMatchObject({ name: "New name", botId: "bot-a" });
    await apply({ action: "pause", routineId: routine.id });
    expect(routines.listRoutines()[0]!.enabled).toBe(false);
    await apply({ action: "resume", routineId: routine.id });
    await apply({ action: "run_now", routineId: routine.id });
    expect(routines.listRuns()[0]).toMatchObject({ routineId: routine.id, botId: "bot-a" });
    await apply({ action: "delete", routineId: routine.id });
    expect(routines.listRoutines()).toHaveLength(0);
  });

  it("applies update, pause, resume, run-now, and delete", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Old name",
      prompt: "Old instructions",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
      durationMinutes: 30,
    });

    const apply = async (proposal: RoutineProposalInput) => {
      const card = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal });
      const result = service.resolve({
        botId: "bot-a",
        threadId: "thread-a",
        requestId: card.requestId,
        behavior: "allow",
      });
      expect(result.state).toBe("applied");
      return { card, result };
    };

    await apply({
      action: "update",
      routineId: routine.id,
      changes: { name: "New name", instructions: "New instructions", durationMinutes: 45 },
    });
    expect(routines.listRoutines()[0]).toMatchObject({
      name: "New name",
      prompt: "New instructions",
      durationMinutes: 45,
    });

    await apply({ action: "pause", routineId: routine.id });
    expect(routines.listRoutines()[0]!.enabled).toBe(false);
    await apply({ action: "resume", routineId: routine.id });
    expect(routines.listRoutines()[0]!.enabled).toBe(true);

    const runNow = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "run_now", routineId: routine.id },
    });
    const runMessage = store.messagesFor("thread-a").find(
      (message) => message.card?.requestId === runNow.requestId,
    )!;
    const runCard = runMessage.card!;
    routines.runNow(routine.id, {
      requestId: runNow.requestId,
      messageId: runMessage.id,
      botId: "bot-a",
      threadId: "thread-a",
      action: "run_now",
      fingerprintVersion: 1,
      fingerprint: cardFingerprint(runCard, runMessage.id),
    });
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: runNow.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "applied" });
    expect(routines.listRuns()).toHaveLength(1);
    expect(routines.routineRequestReceipt(runNow.requestId)).toBeNull();
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: runNow.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "already_settled" });
    expect(routines.listRuns()).toHaveLength(1);

    await apply({ action: "delete", routineId: routine.id });
    expect(routines.listRoutines()).toHaveLength(0);
  });

  it("captures and enforces the routine revision for every manage confirmation", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Mutable routine",
      prompt: "Original instructions",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "pause", routineId: routine.id },
    });
    expect(store.messagesFor("thread-a")[0]!.card?.routineRequest?.operation).toMatchObject({
      action: "pause",
      expectedUpdatedAt: routine.updatedAt,
    });

    const changed = routines.update(routine.id, { name: "Changed elsewhere" })!;
    expect(changed.updatedAt).toBeGreaterThan(routine.updatedAt);
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 409 });
    expect(routines.listRoutines()[0]).toMatchObject({ name: "Changed elsewhere", enabled: true });
    expect(store.messagesFor("thread-a")[0]!.card?.held).toMatch(/changed after this confirmation card/);
  });

  it("settles manage cards whose requested mutation already committed before a crash", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Before",
      prompt: "Original instructions",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const update = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { name: "After" } },
    });

    // Model a crash after routines.json was atomically written but before the
    // transcript card was settled. A retry recognizes the exact end state.
    const updateMessage = store.messagesFor("thread-a")[0]!;
    const updateCard = updateMessage.card!;
    const committed = routines.update(routine.id, { name: "After" }, {
      requestId: update.requestId,
      messageId: updateMessage.id,
      botId: "bot-a",
      threadId: "thread-a",
      action: "update",
      fingerprintVersion: 1,
      fingerprint: cardFingerprint(updateCard, updateMessage.id),
    })!;
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: update.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "applied", resultId: routine.id });
    expect(routines.listRoutines()[0]!.updatedAt).toBe(committed.updatedAt);
    expect(store.messagesFor("thread-a")[0]!.card?.answered).toBe("allow");
    expect(routines.routineRequestReceipt(update.requestId)).toBeNull();

    const deletion = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "delete", routineId: routine.id },
    });
    const deleteMessage = store.messagesFor("thread-a")[1]!;
    const deleteCard = deleteMessage.card!;
    routines.remove(routine.id, {
      requestId: deletion.requestId,
      messageId: deleteMessage.id,
      botId: "bot-a",
      threadId: "thread-a",
      action: "delete",
      fingerprintVersion: 1,
      fingerprint: cardFingerprint(deleteCard, deleteMessage.id),
    });
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: deletion.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "applied", resultId: routine.id });
    expect(store.messagesFor("thread-a")[1]!.card?.answered).toBe("allow");
    expect(routines.routineRequestReceipt(deletion.requestId)).toBeNull();
  });

  it("never mistakes an unrelated matching state for the card's committed operation", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Before",
      prompt: "Safe instructions",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const proposal = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { name: "Reviewed" } },
    });

    routines.update(routine.id, { name: "Reviewed", prompt: "Unrelated changed instructions" });
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 409 });
    expect(store.messagesFor("thread-a")[0]!.card?.answered).toBeUndefined();
  });

  it("rejects a malformed persisted action instead of falling through to delete", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Keep me",
      prompt: "Never delete on malformed input",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "delete", routineId: routine.id },
    });
    const message = store.messagesFor("thread-a")[0]!;
    const card = message.card!;
    Object.assign(card.routineRequest!.operation, { action: "destroy" });

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 400 });
    expect(routines.listRoutines()).toMatchObject([{ id: routine.id, name: "Keep me" }]);
    expect(card.answered).toBeUndefined();

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "deny",
    })).toEqual({ claimed: true, state: "denied" });
    expect(store.messagesFor("thread-a")[0]!.card?.answered).toBe("deny");
  });

  it("reports an already-committed malformed card as applied instead of cancelled", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Before",
      prompt: "Keep the result truthful",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { name: "After" } },
    });
    const message = store.messagesFor("thread-a")[0]!;
    const card = message.card!;
    routines.update(routine.id, { name: "After" }, {
      requestId: proposed.requestId,
      messageId: message.id,
      botId: "bot-a",
      threadId: "thread-a",
      action: "update",
      fingerprintVersion: 1,
      fingerprint: cardFingerprint(card, message.id),
    });
    Object.assign(card.routineRequest!.operation, { action: "future_schema_action" });

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "deny",
    })).toMatchObject({ claimed: true, state: "applied", action: "update", resultId: routine.id });
    expect(store.messagesFor("thread-a")[0]!.card?.answered).toBe("allow");
    expect(routines.listRoutines()[0]!.name).toBe("After");
    expect(routines.routineRequestReceipt(proposed.requestId)).toBeNull();
  });

  it("lets Cancel close a semantically corrupted card when no action committed", async () => {
    const { service, routines, store } = harness();
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal(),
    });
    const card = store.messagesFor("thread-a")[0]!.card!;
    card.routineRequest!.requestId = "nested-wrong-id";

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "deny",
    })).toEqual({ claimed: true, state: "denied" });
    expect(store.messagesFor("thread-a")[0]!.card?.answered).toBe("deny");
    expect(routines.listRoutines()).toHaveLength(0);
  });

  it("shows no next run when an update leaves a paused routine paused", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Paused routine",
      prompt: "Stay paused",
      enabled: false,
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { name: "Still paused" } },
    });

    expect(proposed.nextRunAt).toBeNull();
    expect(proposed.summary).toContain("Remains paused");
    const card = store.messagesFor("thread-a")[0]!.card!;
    expect(card.subtitle).toContain("Action: Update routine");
    expect(card.subtitle).toContain("Name: Still paused");
    expect(card.subtitle).toContain("Next run: None — this alarm remains paused");
    expect(card.subtitle).toContain("Instructions:\nStay paused");
  });

  it("refuses a one-time update that became stale while awaiting confirmation", async () => {
    const { service, routines, clock, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "One time",
      prompt: "Do it",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const scheduledAt = clock.now + 60_000;
    const proposal = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: {
        action: "update",
        routineId: routine.id,
        changes: { schedule: { type: "once", at: new Date(scheduledAt).toISOString() } },
      },
    });
    clock.now = scheduledAt + 1;

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 409 });
    expect(routines.listRoutines()[0]!.schedule.type).toBe("daily");
    expect(store.messagesFor("thread-a")[0]!.card?.held).toMatch(/now in the past/);
  });

  it("never resumes a one-time routine with no future occurrence", async () => {
    const { service, routines, clock } = harness();
    const future = clock.now + 60_000;
    const routine = routines.create({
      botId: "bot-a",
      name: "One time",
      prompt: "Do it",
      enabled: false,
      schedule: { type: "once", at: future },
    });
    const proposal = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "resume", routineId: routine.id },
    });
    clock.now = future + 1;
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 409 });
    expect(routines.listRoutines()[0]).toMatchObject({ enabled: false, nextRunAt: null });

    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "resume", routineId: routine.id },
    })).rejects.toThrow(/new future time/);
  });
});

it("checks the guest who asked even if the host confirms after the turn ends", async () => {
  const { clock, routines, store, options } = harness();
  const owner = { botId: "bot-a", threadId: "room" };
  let guests = ["guest"];
  let off = true;
  const started: string[] = [];
  options.botState = () => "ready";
  options.startChatTurn = async (run) => { started.push(run.routineId); };
  options.switchedOff = (_, ids) => off && ids.includes("guest");
  const service = new RoutineRequestService({ store, routines, now: () => clock.now, roomRequesters: () => guests });
  const proposal = createProposal({ schedule: { type: "once", at: new Date(clock.now + 120_000).toISOString() } });
  const card = await service.propose({ ...owner, proposal });
  guests = [];
  expect(service.resolve({ ...owner, requestId: card.requestId, behavior: "allow" }).state).toBe("applied");
  const routine = routines.listRoutines()[0]!;
  const reloaded = new RoutineManager(options);
  clock.now = routine.nextRunAt!;
  await reloaded.tick();
  expect(started).toEqual([]);
  off = false;
  await reloaded.tick();
  expect(started).toEqual([routine.id]);
});
