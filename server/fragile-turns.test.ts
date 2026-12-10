import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, vi } from "vitest";

import { expectBehavior, fragile } from "./testing/fragile.ts";
import { spawnHarness as spawn, harnessFetch as fetch } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const FAKE_CODEX = join(SERVER_DIR, "testing", "fake-codex-app-server.ts");

describe.skipIf(process.env.OMB_FRAGILE !== "1")("turn races through HTTP and SSE", () => {
  let child: ChildProcess;
  let home: string;
  let holds: string;
  let base: string;
  let stderr = "";
  let stream: SseRecorder;
  const bots: Record<"claude" | "codex", { id: string; threadId: string }> = {} as never;

  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const bot = async (id: string) => (await api("GET", "/api/bots")).body.bots.find((row: any) => row.id === id);
  const replies = async (id: string) => (await bot(id)).messages.filter((m: any) => m.role === "bot" && m.kind === "text");
  const waitFor = (predicate: () => Promise<boolean>, what: string) =>
    vi.waitFor(async () => expect(await predicate(), what).toBe(true), { timeout: 20_000 });
  const runtime = (threadId: string, match: (event: any) => boolean, from: number) =>
    stream.until((frame) => frame.kind === "runtime" && frame.event?.threadId === threadId && match(frame.event) && stream.frames.indexOf(frame) >= from, 12_000).catch((error) => {
      throw new Error(`${error.message}\n${JSON.stringify(stream.frames.slice(from).filter((f) => f.kind === "runtime" || f.kind === "message").map((f) => f.kind === "runtime" ? [f.event.threadId === threadId, f.event.type, f.event.delta] : [f.kind, f.message?.text]))}\n${stderr.slice(-3000)}`);
    });
  const send = async (engine: "claude" | "codex", text: string) => {
    const from = stream.frames.length;
    expect((await api("POST", `/api/bots/${bots[engine].id}/messages`, { text })).status).toBe(202);
    return from;
  };
  const settled = (engine: "claude" | "codex", from: number) => runtime(bots[engine].threadId, (event) => event.type === "turn.completed", from);
  const makeGroup = async (memberIds: string[]) => {
    const { body: { group }, status } = await api("POST", "/api/groups", {
      name: "Planning", memberIds, setup: { defaultResponder: { kind: "everyone" }, bulletin: "" },
    });
    expect(status).toBe(201);
    return group as { id: string; threadId: string };
  };

  beforeAll(async () => {
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    home = createFixtureHome("omb-fragile-");
    holds = join(home, "holds");

    mkdirSync(holds, { recursive: true });
    mkdirSync(join(home, ".orbit"), { recursive: true });
    writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({
      profile: { name: "Pat" },
      instances: {
        claude: { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "stream", FAKE_CLAUDE_HOLD_DIR: holds }, config: { cli: `"${process.execPath}" "${FAKE_CLAUDE}"`, permissionMode: "bypassPermissions" } },
        codex: { driver: "codex", environment: { FAKE_CODEX_MODE: "steer" }, config: { cli: FAKE_CODEX } },
        codexRoom: { driver: "codex", environment: { FAKE_CODEX_MODE: "bench-quiet" }, config: { cli: FAKE_CODEX } },
      },
    }));
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: {
        ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"]
          .flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
        HOME: home,
        USERPROFILE: home,
        APPDATA: join(home, "AppData", "Roaming"),
        LOCALAPPDATA: join(home, "AppData", "Local"),
        CODEX_HOME: join(home, ".codex"),
        OMB_PORT: String(port),
      },
    });
    child.stdout!.resume();
    child.stderr!.on("data", (chunk) => { stderr += String(chunk); });
    await waitFor(async () => {
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      return fetch(`${base}/api/health`).then((res) => res.ok, () => false);
    }, "the server");
    await waitFor(async () => {
      const instances = (await api("GET", "/api/instances")).body.instances;
      return ["claude", "codex", "codexRoom"].every((id) => instances.find((row: any) => row.instanceId === id)?.snapshot.state === "available");
    }, "both engines");
    stream = await openSse(`${base}/api/events`);
  }, 60_000);

  beforeEach(async () => {
    for (const [engine, model] of [["claude", "claude-fake"], ["codex", "gpt-fake-default"]] as const) {
      const created = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${created.id}`, { name: engine, notifications: false, modelSelection: { instanceId: engine, model } });
      bots[engine] = { id: created.id, threadId: created.threadId };
    }
  });

  afterAll(async () => {
    stream?.close();
    if (child && child.exitCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    removeTestData(home);
  });


  fragile("K1 sends one line and receives its answer", async () => {
    const { id, threadId } = bots.claude;
    const text = "Plain send. hold:plain partial:Plain-answer";
    const from = await send("claude", text);
    await runtime(threadId, (event) => event.type === "content.delta" && event.delta === "Plain answer", from);
    writeFileSync(join(holds, "plain"), "");
    await settled("claude", from);
    expect((await bot(id)).messages.filter((row: { text?: string }) => row.text === text)).toHaveLength(1);
    const answers = await replies(id);
    expect(answers).toHaveLength(1);
    expect(answers[0].text).toBeTruthy();
    expect(answers[0].stopped).not.toBe(true);
  });

  fragile("K11 delayed Stop catches the drained reply and returns the rest", async () => {
    const { id, threadId } = bots.claude;
    const path = `/api/bots/${id}`;
    const from = await send("claude", "First. hold:drain-first partial:Draining-first");
    await runtime(threadId, (event) => event.delta === "Draining first", from);
    expect((await api("POST", `${path}/messages`, { text: "Second. hold:drain-second partial:Draining-second", deliver: "after" })).body.queued).toBe(true);
    expect((await api("POST", `${path}/messages`, { text: "Third", deliver: "after" })).body.queued).toBe(true);
    const draining = stream.frames.length;
    writeFileSync(join(holds, "drain-first"), "");
    try {
      await runtime(threadId, (event) => event.delta === "Draining second", draining);
      const stop = await api("POST", `${path}/interrupt`, { threadId });
      expect(stop.status).toBe(200);
      expect(stop.body.returned.map((send: { text: string }) => send.text)).toEqual(["Third"]);
      await waitFor(async () => (await replies(id)).some((message: any) => message.text === "Draining second" && message.stopped === true), "the drained reply stopped");
      expect((await bot(id)).messages.some((message: any) => message.text === "Third")).toBe(false);
    } finally {
      writeFileSync(join(holds, "drain-second"), "");
    }
  });

  fragile("K12 Stop with no body interrupts the running reply", async () => {
    const { id, threadId } = bots.claude;
    const from = await send("claude", "Please stop. hold:bare partial:Bare-answer");
    try {
      await runtime(threadId, (event) => event.delta === "Bare answer", from);
      expect(await api("POST", `/api/bots/${id}/interrupt`)).toEqual({ status: 200, body: { ok: true, returned: [] } });
      await waitFor(async () => (await replies(id)).some((message: any) => message.text === "Bare answer" && message.stopped === true), "the bodyless Stop");
    } finally {
      writeFileSync(join(holds, "bare"), "");
    }
  });

  fragile("K16c Switch refuses to interrupt a reply in a group", async () => {
    const { id, threadId } = bots.claude;
    const group = await makeGroup([id]);
    const path = `/api/groups/${group.id}`;
    const from = stream.frames.length;
    expect((await api("POST", `${path}/messages`, { text: "In the room. hold:group-switch partial:Group-switch", mentionIds: [id] })).status).toBe(202);
    try {
      await runtime(group.threadId, (event) => event.delta === "Group switch", from);
      const response = await api("POST", `/api/bots/${id}/interrupt`, { threadId, requireSettled: true });
      expect(response.status).toBe(409);
      expect((await bot(id)).busy).toBe(true);
      writeFileSync(join(holds, "group-switch"), "");
      const completed = await runtime(group.threadId, (event) => event.type === "turn.completed", from);
      expect(completed.event.ok).toBe(true);
    } finally {
      writeFileSync(join(holds, "group-switch"), "");
    }
  });

  fragile("K17 the legacy pick Stop and edit requests rerun once", async () => {
    const { id, threadId } = bots.claude;
    const path = `/api/bots/${id}`;
    const text = "Please rerun. hold:legacy-switch partial:Legacy-answer";
    const from = await send("claude", text);
    const selection = { instanceId: "codex", model: "gpt-fake-default", mode: "pinned" };
    try {
      await runtime(threadId, (event) => event.delta === "Legacy answer", from);
      const source = (await bot(id)).messages.find((row: any) => row.role === "user" && row.text === text);
      expect((await api("PATCH", path, { modelSelection: selection, holdForSwitch: true })).body.bot.pendingModelSelection).toMatchObject(selection);
      expect((await api("POST", `${path}/interrupt`, { threadId, requireSettled: true })).body).toMatchObject({ stopped: true, returned: [] });
      const rerunFrom = stream.frames.length;
      expect((await api("POST", `${path}/messages/${source.id}/edit`, { text, expectedSelection: selection })).status).toBe(202);
      await runtime(threadId, (event) => event.type === "content.delta" && event.delta === "working", rerunFrom);
      expect((await bot(id)).modelSelection).toMatchObject(selection);
      expect((await bot(id)).messages.filter((row: any) => row.role === "user").map((row: any) => row.text)).toEqual([text, text]);
      await api("POST", `${path}/interrupt`);
    } finally {
      writeFileSync(join(holds, "legacy-switch"), "");
    }
  });

  fragile("K19 Send starts immediately after a plain Stop", async () => {
    const { id, threadId } = bots.claude;
    const from = await send("claude", "Before Stop. hold:before-stop partial:Before-stop");
    try {
      await runtime(threadId, (event) => event.delta === "Before stop", from);
      expect((await api("POST", `/api/bots/${id}/interrupt`)).status).toBe(200);
      const next = stream.frames.length;
      const response = await api("POST", `/api/bots/${id}/messages`, { text: "After Stop. hold:after-stop partial:After-stop" });
      expect(response.status).toBe(202);
      expect(response.body.queued).not.toBe(true);
      await runtime(threadId, (event) => event.delta === "After stop", next);
      writeFileSync(join(holds, "after-stop"), "");
      await settled("claude", next);
    } finally {
      writeFileSync(join(holds, "before-stop"), "");
      writeFileSync(join(holds, "after-stop"), "");
    }
  });

  fragile("K21 group Stop cancels queued room turns while direct Stop leaves them queued", async () => {
    const { id } = bots.claude;
    const other = bots.codex.id;
    expect((await api("PATCH", `/api/bots/${other}`, { modelSelection: { instanceId: "codexRoom", model: "gpt-fake-default" } })).status).toBe(200);
    for (const roomStop of [true, false]) {
      const group = await makeGroup([id, other]);
      const path = `/api/groups/${group.id}`;
      const hold = roomStop ? "whole-room" : "direct-room";
      const fenceHold = `${hold}-fence`;
      const post = (text: string, member: string) => api("POST", `${path}/messages`, {
        text: `@${member === id ? "claude" : "codex"} ${text}`, mentionIds: [member],
      });
      const from = stream.frames.length;
      expect((await post(`Current. hold:${hold} partial:Current-room`, id)).status).toBe(202);
      try {
        const current = await runtime(group.threadId, (event) => event.delta === "Current room", from);
        for (const text of ["Queued one", "Queued two"]) {
          const response = await post(text, other);
          expect(response.status).toBe(202);
          expect(response.body.message.steered).not.toBe(true);
        }
        expect((await api("POST", `${roomStop ? path : `/api/bots/${id}`}/interrupt`)).status).toBe(200);
        writeFileSync(join(holds, hold), "");
        expect((await post(`Fence. hold:${fenceHold} partial:Room-fence`, id)).status).toBe(202);
        const fence = await runtime(group.threadId, (event) => event.delta === "Room fence", from);
        const starts = stream.frames.slice(stream.frames.indexOf(current) + 1, stream.frames.indexOf(fence)).filter((frame) =>
          frame.kind === "runtime" && frame.event?.threadId === group.threadId && frame.event.type === "turn.started");
        if (roomStop) expect(starts).toHaveLength(1);
        else expect(starts.length).toBeGreaterThan(1);
        writeFileSync(join(holds, fenceHold), "");
        await waitFor(async () => !(await bot(id)).busy, "the room fence settled");
      } finally {
        writeFileSync(join(holds, hold), "");
        writeFileSync(join(holds, fenceHold), "");
      }
    }
  });

  fragile("K23 deleting or removing an active group member releases its reply and keeps the other member", async () => {
    const { id } = bots.claude;
    const other = bots.codex.id;
    for (const removeMember of [true, false]) {
      const group = await makeGroup([id, other]);
      const path = `/api/groups/${group.id}`;
      const hold = removeMember ? "room-remove" : "room-delete";
      const from = stream.frames.length;
      expect((await api("POST", `${path}/messages`, { text: `@claude Working. hold:${hold} partial:Member-answer`, mentionIds: [id] })).status).toBe(202);
      try {
        await runtime(group.threadId, (event) => event.delta === "Member answer", from);
        const response = removeMember ? await api("PATCH", path, { memberIds: [other] }) : await api("DELETE", `/api/bots/${id}`);
        expect(response.status).toBe(200);
        const groupReleased = (row: any) => row?.id === group.id && !row.busyBotId &&
          row.memberIds?.length === 1 && row.memberIds[0] === other;
        await stream.until((row) => row.kind === "group" && groupReleased(row.group) && stream.frames.indexOf(row) >= from, 12_000);
        expect((await api("GET", "/api/bots")).body.groups.some(groupReleased)).toBe(true);
        if (removeMember) expect((await bot(id)).busy).toBe(false);
        else expect(await bot(id)).toBeUndefined();
      } finally {
        writeFileSync(join(holds, hold), "");
      }
    }
  });

  fragile("K24b ordinary Send leaves the waiting queue untouched", async () => {
    const data = join(home, ".orbit");
    const queueFiles = () => readdirSync(data).filter((name) => name === "queued-sends.json").map((name) => {
      const stats = statSync(join(data, name));
      return { name, size: stats.size, modified: stats.mtimeMs };
    });
    const before = queueFiles();
    const from = await send("claude", "Ordinary send");
    expect((await settled("claude", from)).event.ok).toBe(true);
    expect(queueFiles()).toEqual(before);
  });

  fragile("K26 legacy Edit works with only text", async () => {
    const { id } = bots.claude;
    const first = await send("claude", "Original. partial:Original-answer");
    await settled("claude", first);
    await waitFor(async () => !(await bot(id)).busy, "the original reply settled");
    const source = (await bot(id)).messages.find((row: any) => row.role === "user");
    const from = stream.frames.length;
    const text = "Edited. partial:Edited-answer";
    expect((await api("POST", `/api/bots/${id}/messages/${source.id}/edit`, { text })).status).toBe(202);
    expect((await settled("claude", from)).event.ok).toBe(true);
    expect((await bot(id)).messages.filter((row: any) => row.role === "user").map((row: any) => row.text)).toEqual([source.text, text]);
  });

  fragile("A4 a delayed Stop leaves the next answer running", async () => {
    const { id, threadId } = bots.claude;
    const first = await send("claude", "First. hold:first partial:First-answer");
    await runtime(threadId, (event) => event.type === "content.delta" && event.delta === "First answer", first);
    const deliverFirstStop = () => api("POST", `/api/bots/${id}/interrupt`, { threadId });
    writeFileSync(join(holds, "first"), "");
    await settled("claude", first);
    await waitFor(async () => !(await bot(id)).busy, "first idle");
    const second = await send("claude", "Second. hold:second partial:Second-answer");
    await runtime(threadId, (event) => event.type === "content.delta" && event.delta === "Second answer", second);
    try {
      const response = await deliverFirstStop();
      expect(response.status).toBe(200);
      writeFileSync(join(holds, "second"), "");
      await settled("claude", second);
      const stopped = (await replies(id)).some((message: { text?: string; stopped?: boolean }) => message.text === "Second answer" && message.stopped === true);
      expectBehavior("A4", stopped, false, true);
    } finally {
      writeFileSync(join(holds, "second"), "");
      await settled("claude", second);
    }
  });

  fragile("A1 a newer Stop prevents a model Switch from restarting work", async () => {
    const { id, threadId } = bots.claude;
    const path = `/api/bots/${id}`;
    const text = "Please summarize. hold:switch";
    const first = await send("claude", text);
    await runtime(threadId, (event) => event.type === "turn.started" || event.type === "session.started", first);
    const source = (await bot(id)).messages.findLast((row: { role: string; text: string }) => row.role === "user" && row.text === text);
    const selection = { instanceId: "codex", model: "gpt-fake-default", mode: "pinned" };
    try {
      expect((await api("PATCH", path, { modelSelection: selection, holdForSwitch: true })).body.bot.busy).toBe(true);
      expect((await api("POST", path + "/interrupt", { threadId, requireSettled: true })).body).toMatchObject({ stopped: true, returned: [] });
      expect((await api("POST", path + "/interrupt", {})).status).toBe(200);
      const before = stream.frames.length;
      const edit = await api("POST", `${path}/messages/${source.id}/edit`, { text, expectedSelection: selection });
      if (edit.status === 202) {
        await runtime(threadId, (event) => event.type === "content.delta" && event.delta === "working", before);
      } else {
        expect([200, 409]).toContain(edit.status);
      }
      expectBehavior("A1", (await bot(id)).busy, false, true);
    } finally {
      writeFileSync(join(holds, "switch"), "");
      await api("POST", path + "/interrupt", {});
    }
  });

  fragile("B3 a direct Stop cancels the rest of the room responders", async () => {
    const { id } = bots.claude;
    const second = bots.codex.id;
    expect((await api("PATCH", `/api/bots/${second}`, { modelSelection: { instanceId: "codexRoom", model: "gpt-fake-default" } })).status).toBe(200);
    const { body: { group }, status } = await api("POST", "/api/groups", {
      name: "Planning", memberIds: [id, second], setup: { defaultResponder: { kind: "everyone" }, bulletin: "" },
    });
    expect(status).toBe(201);
    const from = stream.frames.length;
    const path = `/api/groups/${group.id}`;
    const sent = await api("POST", path + "/messages", { text: "@claude @codex Hold for review. hold:room partial:Room-answer", mentionIds: [id, second] });
    expect(sent.status).toBe(202);
    await runtime(group.threadId, (event) => event.type === "content.delta" && event.delta === "Room answer", from);
    expect((await api("POST", `/api/bots/${id}/interrupt`, {})).status).toBe(200);
    writeFileSync(join(holds, "room"), "");
    const fenceFrom = stream.frames.length;
    try {
      // A later request to the first bot cannot start until the room's previous operation settles.
      const fence = await api("POST", path + "/messages", { text: "@claude Confirm the room is ready. hold:fence partial:Room-ready", mentionIds: [id] });
      expect(fence.status).toBe(202);
      const reached = await runtime(group.threadId, (event) => event.type === "content.delta" && event.delta === "Room ready", fenceFrom);
      const secondSpoke = stream.frames.slice(from, stream.frames.indexOf(reached)).some((frame) =>
        frame.kind === "message" && frame.threadId === group.threadId && frame.message?.role === "bot" && frame.message.from?.botId === second);
      expectBehavior("B3", secondSpoke, false, true);
    } finally {
      writeFileSync(join(holds, "fence"), "");
      await api("POST", path + "/interrupt", {});
    }
  });
});
