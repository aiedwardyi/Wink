import { EventEmitter } from "node:events";
import { testHome } from "../server/testing/test-home.ts";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../server/t3/app.mjs";
import { createThreadRoutes } from "../server/thread-routes.ts";
import { catalog } from "../lab/t3/live/models.mjs";

const instances = catalog([{ instanceId: "codex", driver: "codex", enabled: true, installed: true,
  status: "ready", auth: { status: "authenticated" }, models: [{ slug: "sample", name: "Sample", isCustom: false, capabilities: null }] }]);
const prepared = vi.fn((instructions, text) => ({ text: instructions + text }));

// oxlint-disable-next-line anti-slop/no-module-mocking -- keep all databases in the test home.
vi.mock("../lab/t3/runtime/release.mjs", () => ({ scratch: dirname(testHome()) }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- no engine processes.
vi.mock("../server/t3/host.mjs", () => ({ startHost: () => ({ instances, providers: instances, prepare: prepared, close() {} }) }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- no terminal integrations.
vi.mock("../server/t3/tools.mjs", () => ({ openTools: () => ({ close() {} }) }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- a settled turn at the provider boundary.
vi.mock("../lab/t3/runtime.mjs", () => ({
  openT3: ({ live, onEvent }) => ({
    resume() {}, close() {}, scope() { return { threadId: "thread", projectId: "project", t3ThreadId: "native" }; },
    async send(input) {
      await live.prepare(input);
      const { messageId, threadId, engine: providerInstanceId } = input;
      const scope = { ...this.scope(), messageId, runId: messageId, t3MessageId: messageId, attemptId: messageId, attemptOrdinal: 1 };
      const row = { id: messageId, rootNodeId: messageId, providerInstanceId, status: "completed" };
      live.onProjection({
        run: { ...row, threadId: "native", userMessageId: messageId, activeAttemptId: messageId },
        attempt: { ...row, runId: messageId, attemptOrdinal: 1 }, items: [],
      }, scope);
      onEvent({ ...scope, threadId, type: "done", text: "The report is ready." });
      return { runId: messageId, delivery: "started" };
    },
  }),
}));

const bot = { id: "bot", name: "Atlas", threadId: "thread", cwd: testHome(), modelSelection: { instanceId: "codex", model: "sample" } };
function open(activity = () => {}, services = {}) {
  return createApp({ root: testHome(), restoreAccounts() {}, lookup: (id, thread) => id === (thread ? bot.threadId : bot.id) ? bot : undefined,
    started(chat) { activity(chat, "working"); }, settled(chat) { activity(chat, "idle"); }, context: () => "", pin() {}, ...services });
}

let app;
afterEach(async () => { await app?.close(); });

async function request(path, body) {
  const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), { headers: {}, method: body ? "POST" : "GET" });
  const res = { writeHead(status) { this.status = status; }, end(data) { this.body = JSON.parse(data); } };
  const match = path.match(/^\/api\/threads\/([\w-]+)\/messages\/([\w.-]+)\/reactions$/);
  if (match) {
    const routes = createThreadRoutes({ dataDir: testHome(), store: { toggleReaction: () => null },
      clientMessage: row => row, previewReaction: app.react });
    await routes.reaction(req, res, match);
  } else await app.handle(req, res, new URL(path, "http://localhost"), true);
  return res;
}
const send = (sendId, replyToId) => request("/api/t3/bots/bot/messages", { threadId: "thread", sendId, text: "Please explain", replyToId });
const messages = async () => (await request("/api/t3/bots?botId=bot")).body.bots[0].messages;

it("reopens posted cards, catches up a closed-page decision and routes a phone response once", async () => {
  const service = [
    { kind: "options", card: { askUser: true, options: ["yes"] } },
    { kind: "screen", image: "layout.png" },
    { kind: "secret", secret: { label: "Test key" } },
    { kind: "connector", connector: { label: "Test app" } },
    { kind: "options", card: { requestId: "schedule", routineRequest: { operation: { action: "delete", id: "sample" } } } },
    { kind: "options", card: { requestId: "peer", tool: "ask_bot" } },
  ].map((item, i) => ({ ...item, role: "bot", id: "card" + i, at: 100 + i }));
  app = open();
  await send("start");
  for (const card of service) await app.card("thread", card);
  await app.close();
  service[3].connector.status = "connected";
  const respondCard = vi.fn((_res, threadId, requestId, behavior) => {
    const row = service.find(item => item.card?.requestId === requestId);
    if (row.card.answered) throw Object.assign(new Error("Approval unavailable"), { status: 409 });
    row.card.answered = behavior;
    void app.card(threadId, row);
    return { ok: true };
  });
  app = open(undefined, { copiedHistory: () => service, respondCard });
  expect((await messages()).slice(-6)).toMatchObject(service);
  const decide = path => request(path, { requestId: "peer", behavior: "allow" });
  expect((await decide("/api/threads/thread/respond")).status).toBe(200);
  expect((await messages()).at(-1).card.answered).toBe("allow");
  expect((await decide("/api/t3/bots/bot/respond")).status).toBe(409);
  expect((await messages()).filter(item => item.card?.requestId === "peer")).toHaveLength(1);
});

it("reports a busy bot to the shared list until the turn settles", async () => {
  const states = [];
  app = open((bot, activity) => states.push([bot.threadId, activity]));
  await send("busy");
  expect(states).toEqual([["thread", "working"], ["thread", "idle"]]);
});

it("sends on a saved model outside the picker without changing the selection", async () => {
  app = open();
  expect((await send("off-list")).status).toBe(200);
  const current = (await request("/api/t3/bots?botId=bot")).body.bots[0];
  expect(current.modelSelection).toMatchObject(bot.modelSelection);
  expect(current.messages.at(-1).text).toBe("The report is ready.");
});

it("toggles a new Preview reply by its own id through the regular endpoint and keeps it across reopen", async () => {
  app = open();
  await send("first");
  const answer = (await messages()).at(-1);
  expect(answer.role).toBe("bot");
  const path = "/api/threads/thread/messages/" + answer.id + "/reactions";
  const mark = { emoji: "👍", by: "user" };
  const frames = [];
  const stream = Object.assign(new EventEmitter(), {
    writeHead() {}, write: data => frames.push(JSON.parse(data.split("data: ")[1])), end() { this.emit("close"); },
  });
  await app.handle({ method: "GET", headers: {} }, stream, new URL("http://localhost/api/t3/events?botId=bot"), true);
  expect((await request(path, mark)).status).toBe(200);
  expect(frames.at(-1)).toMatchObject({ kind: "message.patch", threadId: "thread", message: { id: answer.id, reactions: [mark] } });
  await app.close();
  app = open();
  expect((await messages()).at(-1)).toMatchObject({ id: answer.id, reactions: [mark] });
  expect((await request(path, mark)).body.message.reactions).toBeUndefined();
  expect((await messages()).at(-1).reactions).toBeUndefined();
  expect((await request(path.replace("/thread/", "/other/"), mark)).status).toBe(404);
});

it("quotes a Preview reply only for the provider, persists the link and rejects changed or missing targets", async () => {
  app = open();
  await send("question");
  const answer = (await messages()).at(-1);
  expect((await send("followup", answer.id)).status).toBe(200);
  expect(prepared.mock.results.at(-1).value.text).toContain("--- quoted excerpt ---\nThe report is ready.");
  expect((await send("followup", "question")).status).toBe(409);
  expect((await send("missing", "absent")).status).toBe(404);
  await app.close();
  app = open();
  expect((await messages()).at(-2)).toMatchObject({ id: "followup", text: "Please explain", replyToId: answer.id });
  const path = "/api/threads/thread/messages?around=" + answer.id + "&limit=1";
  expect(app.messageLookup("GET", new URL(path, "http://localhost"))).toBe(true);
  expect((await request(path)).body.messages).toEqual([answer]);
  expect((await request("/api/t3/bots/bot/messages/followup/edit", { text: "Please explain" })).status).toBe(200);
  expect((await messages()).at(-2).replyToId).toBe(answer.id);
});
