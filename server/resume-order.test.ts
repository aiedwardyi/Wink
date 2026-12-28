import { describe, expect, it, vi } from "vitest";

import { steadyNow } from "../shared/steady-time.ts";
import { listedRuns, workerRuns } from "../src/lib/worker-runs.ts";
import { callTool } from "./drivers/terminal-proxy.ts";
import { commitLaunchNote } from "./launch-note.ts";
import { requestCredentials } from "./phone-auth.ts";
import { Store } from "./store.ts";
import { terminalResumeResponse } from "./terminal-resume.ts";
import { setTestTime } from "./testing/test-time.ts";

const PANE = "5d09c0d0-2844-43b0-982e-88305df70570";
const LABEL = "A | Opus 5.5 | high";
const ACCESS = { url: "http://bridge.invalid", token: "test" };

function fixture() {
  const store = new Store(() => ({ instanceId: "claude", model: "fixture" }));
  const bot = store.createBot({ name: "Wink" });
  const report = (text = "DONE A branch=x sha=y dirty=no") => store.appendMessage(bot.threadId, {
    role: "bot", kind: "note", at: steadyNow(),
    text: `[pane ${PANE.slice(0, 8)}] [${LABEL}] from Wink (${bot.id}): ${text}`,
  });
  store.appendMessage(bot.threadId, {
    role: "bot", kind: "launch", at: steadyNow(),
    text: `Launched ${LABEL}\nLabel: ${LABEL}\nWorking folder: C:\\repo\nSession: ${PANE}`,
  });
  report();
  const snapshot = {
    sessionId: PANE, generation: 2, screenText: "echo ok", label: LABEL, cwd: "C:\\repo",
    panes: [{ sessionId: "main", generation: 1, main: true }, { sessionId: PANE, generation: 2, label: LABEL, main: false }],
  };
  const stateNow = () => listedRuns(workerRuns(store.activePath(bot.threadId)).map((run) => ({ run, state: run.state })), new Set([PANE]))[0]?.state;
  const resumes = () => store.activePath(bot.threadId).filter((message) => message.text?.startsWith("Resumed "));
  const commit = (fetchImpl: typeof fetch, resumed = true, sent: { submittedAt?: number; submittedAgo?: number } = {}) => commitLaunchNote({
    access: ACCESS,
    botId: bot.id,
    threadId: bot.threadId,
    activeLeaf: (threadId) => store.activeLeaf(threadId),
    appendMessage: (threadId, text, _, fields) => store.appendMessage(threadId, { role: "bot", kind: "launch", text, ...fields }),
    ...sent,
  }, PANE, resumed, fetchImpl);
  return { store, bot, report, snapshot, stateNow, resumes, commit };
}

describe("permission close during a follow-up", () => {
  it.each(["typed", "snapshot", "terminal_send"])("records the real %s resume across a quiet close", async path => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      setTestTime(1_000);
      const f = fixture();
      const afterMessageId = f.store.activePath(f.bot.threadId).at(-1)!.id;
      const close = () => f.store.appendMessage(f.bot.threadId, {
        role: "bot", kind: "note", at: steadyNow(), workerPermission: "closed", quiet: true,
        text: `[pane ${PANE.slice(0, 8)}] [${LABEL}] from Wink (${f.bot.id}): PERMISSION CLOSED: The worker has moved on.`,
      });
      setTestTime(2_025);
      if (path === "typed") close();
      const snapshot = async () => {
        if (path !== "typed") close();
        return Response.json(f.snapshot);
      };
      if (path === "terminal_send") {
        await f.commit(snapshot, true, { submittedAgo: 25 });
      } else {
        const context = { store: f.store, access: ACCESS, credentials: requestCredentials(false, false, true, undefined) };
        await terminalResumeResponse(context, f.bot.id, { sessionId: PANE, submittedAgo: 25, afterMessageId }, snapshot);
      }
      expect(f.resumes()).toHaveLength(1);
      expect(f.stateNow()).toBe("working");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("terminal_send resume ordering", () => {
  it("records the resume when only a summary arrives during the snapshot", async () => {
    const f = fixture();
    await f.commit(async () => {
      f.report("Previous checks passed.");
      return Response.json(f.snapshot);
    });
    expect(f.stateNow()).toBe("working");
    expect(f.resumes()).toHaveLength(1);
  });

  it("stays done when the follow-up reports while the launch note is reading the pane", async () => {
    const f = fixture();
    let note: Promise<unknown> = Promise.resolve();
    const fetchImpl: typeof fetch = async (url, init) => {
      if (!String(url).endsWith("/launch-note")) return Response.json(f.snapshot);
      expect(String(init?.body)).toContain("\"resumed\":true");
      note = f.commit(async () => {
        f.report("DONE A branch=x sha=z dirty=no");
        return Response.json(f.snapshot);
      }, true);
      return Response.json(await note);
    };
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const result = callTool("terminal_send", fetchImpl, {
        host: "http://bridge.invalid", token: "test", botId: f.bot.id, harness: "http://harness.invalid", commsToken: "test",
      }, { text: "echo ok\n", sessionId: PANE, generation: 2 });
      await vi.runAllTimersAsync();
      expect((await result).isError).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
    expect(await note).toEqual({ skipped: true });
    expect(f.resumes()).toEqual([]);
    expect(f.stateNow()).toBe("done");
  });

  it("shows working when the report is already in before terminal_send", async () => {
    const f = fixture();
    let note: Promise<unknown> = Promise.resolve();
    const fetchImpl: typeof fetch = async (url, init) => {
      if (!String(url).endsWith("/launch-note")) return Response.json(f.snapshot);
      expect(String(init?.body)).toContain("\"resumed\":true");
      note = f.commit(async () => Response.json(f.snapshot), true);
      return Response.json(await note);
    };
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const result = callTool("terminal_send", fetchImpl, {
        host: "http://bridge.invalid", token: "test", botId: f.bot.id, harness: "http://harness.invalid", commsToken: "test",
      }, { text: "echo ok\n", sessionId: PANE, generation: 2 });
      await vi.runAllTimersAsync();
      expect((await result).isError).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
    expect(await note).toMatchObject({ messageId: expect.any(String) });
    expect(f.resumes()).toHaveLength(1);
    expect(f.resumes()[0]?.text).toMatch(/Submitted: \d+/);
    expect(f.stateNow()).toBe("working");
  });

  // The line gets its Enter after 50 ms and the bridge answers 50 ms after that; the worker may report meanwhile, and the server hear of it late.
  async function lateEnter(f: ReturnType<typeof fixture>, reportsAt?: number, late = 0) {
    let note: Promise<unknown> = Promise.resolve();
    const pass = (ms: number) => setTestTime(Date.now() + ms);
    const fetchImpl: typeof fetch = async (url, init) => {
      if (String(url).endsWith("/launch-note")) {
        pass(late);
        note = f.commit(async () => Response.json(f.snapshot), true, JSON.parse(String(init?.body)));
        return Response.json(await note);
      }
      if (init?.method !== "POST") return Response.json(f.snapshot);
      expect(JSON.parse(String(init.body))).toMatchObject({ text: "echo ok", enter: true });
      let submittedAt = 0;
      for (const at of [25, 50, 75, 100]) {
        pass(25);
        if (at === 50) submittedAt = Date.now();
        if (at === reportsAt) f.report("DONE A branch=x sha=z dirty=no");
      }
      return Response.json({ ...f.snapshot, submittedAt });
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    try {
      const result = callTool("terminal_send", fetchImpl, {
        host: "http://bridge.invalid", token: "test", botId: f.bot.id, harness: "http://harness.invalid", commsToken: "test",
      }, { text: "echo ok\n", sessionId: PANE, generation: 2 });
      await vi.runAllTimersAsync();
      expect((await result).isError).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
    return note;
  }

  it.each([0, 220])("stays done when the follow-up reports during the Enter write and the server hears of it %i ms late", async (late) => {
    const f = fixture();
    expect(await lateEnter(f, 75, late)).toEqual({ skipped: true });
    expect(f.resumes()).toEqual([]);
    expect(f.stateNow()).toBe("done");
  });

  it("shows working when the line before it reports while the follow-up waits for its Enter", async () => {
    const f = fixture();
    expect(await lateEnter(f, 25)).toMatchObject({ messageId: expect.any(String) });
    expect(f.resumes()).toHaveLength(1);
    expect(f.stateNow()).toBe("working");
  });

  it("shows working through a slow Enter write when the follow-up has not reported", async () => {
    const f = fixture();
    expect(await lateEnter(f)).toMatchObject({ messageId: expect.any(String) });
    expect(f.resumes()).toHaveLength(1);
    expect(f.stateNow()).toBe("working");
  });
});

describe("typed resume ordering", () => {
  it("keeps a typed resume across plain summaries during Enter and the snapshot", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      setTestTime(1_000);
      const f = fixture();
      const afterMessageId = f.store.activePath(f.bot.threadId).at(-1)!.id;
      const context = { store: f.store, access: ACCESS, credentials: requestCredentials(false, false, true, undefined) };
      setTestTime(2_025);
      f.report("Checks passed.");
      setTestTime(2_050);
      const result = await terminalResumeResponse(context, f.bot.id, { sessionId: PANE, submittedAgo: 50, afterMessageId }, async () => {
        f.report("See the report above.");
        return Response.json(f.snapshot);
      });
      expect(result.status).toBe(201);
      expect(f.stateNow()).toBe("working");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays done when the follow-up reports while the snapshot is in flight", async () => {
    const f = fixture();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      f.report("DONE A branch=x sha=z dirty=no");
      return Response.json(f.snapshot);
    });
    const context = { store: f.store, access: ACCESS, credentials: requestCredentials(false, false, true, undefined) };
    expect(await terminalResumeResponse(context, f.bot.id, { sessionId: PANE }, fetchImpl)).toEqual({ status: 200, body: { resumed: false } });
    expect(f.resumes()).toEqual([]);
    expect(f.stateNow()).toBe("done");
  });

  it("shows working when the report is already in before the typed line", async () => {
    const f = fixture();
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(f.snapshot));
    const context = { store: f.store, access: ACCESS, credentials: requestCredentials(false, false, true, undefined) };
    expect(await terminalResumeResponse(context, f.bot.id, { sessionId: PANE }, fetchImpl)).toMatchObject({ status: 201, body: { resumed: true } });
    expect(f.resumes()[0]?.text).toMatch(/Submitted: \d+/);
    expect(f.stateNow()).toBe("working");
  });

  it("stays done when the follow-up reports before a resume request with no row id", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      setTestTime(1_000);
      const f = fixture();
      const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(f.snapshot));
      const context = { store: f.store, access: ACCESS, credentials: requestCredentials(false, false, true, undefined) };
      setTestTime(2_025);
      f.report("DONE A branch=x sha=z dirty=no");
      setTestTime(2_050);
      expect(await terminalResumeResponse(context, f.bot.id, { sessionId: PANE, submittedAgo: 50 }, fetchImpl)).toEqual({ status: 200, body: { resumed: false } });
      expect(f.resumes()).toEqual([]);
      expect(f.stateNow()).toBe("done");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows working at the submit time when a resume request with no row id beats the report", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      setTestTime(1_000);
      const f = fixture();
      const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(f.snapshot));
      const context = { store: f.store, access: ACCESS, credentials: requestCredentials(false, false, true, undefined) };
      setTestTime(2_050);
      expect(await terminalResumeResponse(context, f.bot.id, { sessionId: PANE, submittedAgo: 50 }, fetchImpl)).toMatchObject({ status: 201, body: { resumed: true } });
      expect(f.resumes()[0]?.text).toMatch(/Submitted: 2000$/);
      expect(f.stateNow()).toBe("working");
    } finally {
      vi.useRealTimers();
    }
  });
});
