import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Page } from "playwright";
import { pictureContext, shootPicture } from "../../../.claude/skills/verify-wink/picture-shots.mjs";
import { bubble, settled, submit } from "../compare/proof.ts";
import { catalog } from "../live/models.mjs";
import { scratch } from "../runtime/release.mjs";
import { activityFeed } from "./activity.ts";
import { withChat } from "./browser.ts";
import { threadId } from "./chat.ts";
import { createConnection, type ConnectionOptions } from "./connect.ts";

const card = (page: Page) => page.locator("[data-pending-approval]");
const respond = "/api/threads/" + threadId + "/respond";
const prompt = "Read the draft for the quarterly planning team?\n초안을 확인해 주세요.";
const partial = "Reviewing the draft";
const answer = partial + " is complete.";
type Item = Record<string, unknown>;

test("a repeated turn start cannot release a decision or reopen a retired request", () => {
  const turn = { threadId, turnId: "turn", provider: "codex", providerInstanceId: "sample",
    eventId: "start", createdAt: new Date().toISOString(), type: "turn.started" } as const;
  const opened = { ...turn, type: "request.opened", requestType: "permission", tool: "file-read",
    eventId: "open", itemId: "item", requestId: "read", summary: prompt } as const;
  const resolved = { ...turn, type: "request.resolved", eventId: "close", itemId: "item", requestId: "read",
    source: "user", behavior: "allow" } as const;
  const allow = { type: "decideRequest", threadId, requestId: "read", behavior: "allow" } as const;
  let pending: (string | undefined)[] = [];
  const feed = activityFeed(view => { pending = view.requests.map(row => row.card?.requestId); });
  feed.start(turn);
  for (const other of [{ threadId: "other" }, { turnId: "old" }, { providerInstanceId: "other" }]) {
    feed.observe({ ...opened, ...other });
  }
  assert.deepEqual(pending, []);
  feed.observe(opened);
  feed.observe(opened);
  feed.observe({ ...resolved, itemId: "wrong" });
  assert.deepEqual(pending, ["read"]);
  assert.equal(feed.claim({ ...allow, threadId: "other" }), false);
  assert.equal(feed.claim({ ...allow, message: "extra" }), false);
  assert.equal(feed.claim({ ...allow, behavior: "answer" }), false);
  assert.equal(feed.claim(allow), true);
  feed.start(turn);
  feed.observe(opened);
  assert.equal(feed.claim(allow), false);
  feed.observe(resolved);
  feed.observe(opened);
  feed.observe({ ...resolved, requestId: "retired" });
  feed.observe({ ...opened, requestId: "retired" });
  assert.deepEqual(pending, []);
  feed.start({ ...turn, turnId: "next" });
  feed.observe(opened);
  assert.equal(feed.claim(allow), false);
});

function fixture(root: string) {
  let runtime: Parameters<ConnectionOptions["openRuntime"]>[0];
  let messageId = "";
  let items: Item[] = [];
  const commands: string[][] = [];
  const scope = () => ({
    threadId, messageId, projectId: "project", t3ThreadId: "native", t3MessageId: messageId,
    runId: "run-" + messageId, attemptId: "attempt-" + messageId, attemptOrdinal: 1,
  });
  function project(rows: Item[]) {
    const current = scope();
    const shared = { rootNodeId: "root", providerInstanceId: "sample", status: "running" };
    items = rows;
    runtime.live.onProjection({
      run: { ...shared, threadId: current.t3ThreadId, id: current.runId,
        activeAttemptId: current.attemptId, userMessageId: messageId },
      attempt: { ...shared, id: current.attemptId, runId: current.runId, attemptOrdinal: 1 },
      items: rows.map(row => ({ threadId: current.t3ThreadId, runId: current.runId, nodeId: "root",
        rootNodeId: "root", updatedAt: new Date().toISOString(), ...row })),
    }, current);
  }
  const connection = createConnection({
    root, session: { sessionId: "session", actorId: "owner", ownerId: "owner" },
    instances: catalog([{ instanceId: "sample", driver: "codex", enabled: true, installed: true,
      status: "ready", auth: { status: "unknown" }, supportedRuntimeModes: ["approval-required"],
      models: [{ slug: "sample", name: "Sample", isCustom: false, capabilities: null }] }]),
    selection: { instanceId: "sample", model: "sample" },
    clientIdForPage: page => page,
    loadBot: ({ botId, ownerId }) => ({ id: botId, ownerId, name: "Quarterly planning assistant" }),
    loadMemory: () => [],
    loadMembership: access => ({ ...access, allowed: true }),
    async openRuntime(input) {
      runtime = input;
      return {
        scope,
        async send(send) {
          await input.live.prepare(send);
          messageId = send.messageId;
          project([]);
          return { runId: scope().runId, delivery: "started" };
        },
        async stop() {},
        async close() {},
      };
    },
    async command({ requestId, decision }) {
      commands.push([requestId, String(decision)]);
      project(items.map(item => item.requestId === requestId
        ? { ...item, status: decision === "accept" ? "completed" : "cancelled" } : item));
      return commands.length;
    },
  });
  return { ...connection, commands, project,
    emit(type: "delta" | "waiting" | "done", text = "") { runtime.onEvent({ ...scope(), type, text }); },
  };
}

function ask(requestId: string, detail = prompt) {
  return { id: "item-" + requestId, type: "approval_request", requestId, requestKind: "file-read",
    status: "waiting", prompt: detail };
}

function plan(completed: number) {
  return { id: "plan", type: "todo_list", status: completed === 2 ? "completed" : "running",
    steps: [1, 2].map(n => ({ status: n <= completed ? "completed" : "pending" })) };
}

test("ChatView shows scoped progress and sends one decision per current approval", { timeout: 120000 }, async t => {
  const shots = mkdtempSync(join(scratch, "chat-activity-"));
  console.log("Synthetic chat activity", shots);
  const chat = fixture(shots);
  t.after(chat.close);
  const errors: string[] = [];
  const posts: unknown[] = [];
  const observe = (page: Page) => page.on("pageerror", error => errors.push(error.message));
  await withChat(chat.openRuntime, async (openPage, disconnect) => {
    const page = await openPage(pictureContext(), observe);
    const peer = await openPage(pictureContext(360), observe);
    page.on("request", request => {
      if (request.url().endsWith(respond)) posts.push(request.postDataJSON());
    });
    const log = page.getByRole("log");
    const first = ask("read");
    const second = ask("notes", "Read the private notes?");
    await submit(page, "Check the draft.");
    chat.emit("delta", "Reviewing");
    await bubble(page, "bot", "Reviewing").waitFor();
    chat.project([plan(0), first]);
    chat.project([plan(1), first]);
    chat.project([plan(1), first]);
    chat.emit("delta", " the draft");
    await bubble(page, "bot", partial).waitFor();
    assert.deepEqual({
      plan: await log.getByText("Plan 1 of 2 steps complete", { exact: true }).count(),
      prompt: await card(page).locator("pre").allTextContents(),
    }, { plan: 1, prompt: [prompt] });
    assert.equal(await log.getByText(/0 of 2 steps/).count(), 0);
    chat.emit("waiting");
    chat.project([plan(2), first, second]);
    await card(page).getByText("1 of 2").waitFor();
    await log.getByText("Plan 2 of 2 steps complete", { exact: true }).waitFor();
    assert.equal(await bubble(page, "bot", partial).count(), 1);
    assert.equal(await card(page).getByText("Always allow").count(), 0);
    await shootPicture(page, join(shots, "desktop.png"), shots);

    await bubble(peer, "bot", partial).waitFor();
    assert.equal(await card(peer).count(), 0);
    await peer.reload();
    await bubble(peer, "bot", partial).waitFor();
    assert.equal(await card(peer).count(), 0);
    assert.ok(!(await peer.locator("body").innerText()).includes("quarterly planning"));
    assert.equal(await peer.evaluate(async url => (await fetch(url, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: "read", behavior: "allow" }) })).status, respond), 409);
    assert.deepEqual(chat.commands, []);

    await page.reload();
    await card(page).getByText("1 of 2").waitFor();
    assert.equal(await card(page).locator("pre").textContent(), prompt);
    await bubble(page, "bot", partial).waitFor();
    const allowed = page.waitForResponse(res => res.url().endsWith(respond));
    await card(page).getByRole("button", { name: "Allow once" }).evaluate(button => {
      if (!(button instanceof HTMLButtonElement)) throw new Error("Expected an approval button");
      button.click();
      button.click();
    });
    assert.equal((await allowed).status(), 200);
    await card(page).getByText(second.prompt).waitFor();
    await page.reload();
    await card(page).getByText(second.prompt).waitFor();
    assert.equal(await card(page).getByText("1 of 2").count(), 0);
    const denied = page.waitForResponse(res => res.url().endsWith(respond));
    await card(page).getByRole("button", { name: "Deny" }).click();
    assert.equal((await denied).status(), 200);
    await card(page).waitFor({ state: "detached" });
    assert.deepEqual(posts, [{ requestId: "read", behavior: "allow" }, { requestId: "notes", behavior: "deny" }]);
    assert.deepEqual(chat.commands, [["read", "accept"], ["notes", "decline"]]);
    chat.project([first, second]);
    chat.emit("delta", " is complete.");
    await bubble(page, "bot", answer).waitFor();
    assert.equal(await card(page).count(), 0);
    chat.emit("done", answer);
    await settled(page, answer);
    await settled(peer, answer);
    await peer.context().close();
    await page.reload();
    await settled(page, answer);
    assert.equal(await card(page).count(), 0);
    assert.equal(await bubble(page, "bot", partial).count(), 1);
    console.log("PASS page isolation, replay, Allow once, Deny and one streamed answer");

    await submit(page, "Check the steps.");
    const shell = { id: "check", type: "command_execution", status: "running", input: "private input" };
    const helper = { id: "job", type: "subagent", subagentId: "child", nodeId: "child", status: "running",
      origin: "provider_native", driver: "codex", providerInstanceId: "sample", childThreadId: "child-thread",
      startedAt: null, result: null };
    chat.project([shell, helper, { ...ask("foreign"), rootNodeId: "other" }]);
    chat.emit("delta", "Checking the first step.");
    await bubble(page, "bot", "Checking the first step.").waitFor();
    assert.equal(await card(page).count(), 0);
    await log.getByRole("button", { name: /2 steps/ }).click();
    await log.getByText("shell", { exact: true }).waitFor();
    await log.getByText("working", { exact: true }).waitFor();
    assert.ok(!(await log.innerText()).includes("private input"));
    chat.project([shell, { ...helper, status: "completed" }, ask("expired")]);
    await card(page).waitFor();
    assert.equal(await log.getByText("working", { exact: true }).count(), 0);
    await disconnect(page);
    await card(page).waitFor({ state: "detached" });
    const current = ask("current", "Read the updated draft?");
    chat.project([current]);
    await page.context().setOffline(false);
    await card(page).getByText(current.prompt).waitFor();
    assert.equal(await card(page).getByText("1 of 2").count(), 0);
    const stopped = page.waitForResponse(res => res.url().endsWith("/interrupt"));
    await card(page).getByRole("button", { name: "Cancel turn" }).click();
    assert.equal((await stopped).status(), 200);
    await page.getByText("Stopped", { exact: true }).waitFor();
    assert.equal(await card(page).count(), 0);
    assert.equal(posts.length, 2);
    console.log("PASS tool fold, scope, offline replacement and Cancel turn without a decision");
    await page.context().close();

    for (const [width, font] of [[360, ""], [392, ""], [392, "Verdana"]] as const) {
      const phone = await openPage(pictureContext(width), observe);
      const name = "phone-" + width + font;
      await submit(phone, "Review the schedule for " + ["quarterly-planning-team", "example.invalid"].join("@"), "tap");
      chat.emit("delta", "Checking the schedule.");
      chat.project([plan(1), ask(name)]);
      await card(phone).waitFor();
      await phone.getByRole("log").getByText("Plan 1 of 2 steps complete").waitFor();
      await bubble(phone, "bot", "Checking the schedule.").waitFor();
      await shootPicture(phone, join(shots, name + ".png"), shots, { font });
      assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      chat.project([]);
      await card(phone).waitFor({ state: "detached" });
      chat.emit("done", "Schedule checked.");
      await phone.locator("[data-orbit-composer-stop]").waitFor({ state: "hidden" });
      assert.equal(await phone.getByRole("log").getByText(/1 of 2 steps/).count(), 0);
      await phone.context().close();
    }
    assert.equal(chat.commands.length, 2);
    assert.deepEqual(errors, []);
  }, chat.chatOptions);
});
