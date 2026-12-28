import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import { readDecisions } from "../decision-log.ts";
import { listDevices, writeDeviceRecord } from "../device-sync.ts";
import { loadOrCreateSyncWorkspace, markSynced, syncedModelFields } from "../profile-sync.ts";
import type { Message } from "../store.ts";
import { harnessFetch as fetch, harnessToken, spawnHarness, stopHarness } from "../testing/harness-auth.ts";
import { call, hostOf, signInDevice } from "../testing/page-pcs.ts";
import { freePortBlock } from "../testing/ports.ts";
import { createFixtureHome, removeTestData } from "../testing/test-home.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const children: ChildProcess[] = [];
const homes: string[] = [];
const wait = { timeout: 15_000 };
const homeFor = (name: string) => {
  const home = createFixtureHome(name);
  homes.push(home);
  return home;
};

async function pc(deviceId: string, port: number, other: number, folder: string) {
  const home = homeFor("approval-" + deviceId + "-");
  const data = join(home, ".orbit");
  mkdirSync(data);
  mkdirSync(join(home, "work"));
  mkdirSync(join(home, ".grok"));
  writeFileSync(join(home, ".grok", "auth.json"), JSON.stringify({ account: { key: "test-key" } }));
  const dump = join(home, "decision.json"), steps = join(home, "steps");
  const questions = join(home, "questions.json");
  writeFileSync(questions, JSON.stringify({ trigger: "choose a layout", questions: [{ id: "layout", question: "Which layout?", options: [{ label: "Columns" }] }] }));
  const cli = (name: string) => `"${process.execPath}" "${join(root, "server", "testing", name)}"`;
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {
    approve: { driver: "codex", config: { cli: cli("fake-codex-app-server.ts"), fullAuto: true },
      environment: { FAKE_CODEX_MODE: "bench-quiet", FAKE_CODEX_APPROVAL: "check", FAKE_CODEX_DUMP: dump, FAKE_CODEX_STEPS: steps, FAKE_CODEX_QUESTION_FILE: questions } },
    claude: { driver: "claudeAgent", config: { cli: cli("fake-claude-cli.ts") },
      environment: { FAKE_CLAUDE_MODE: "wink-tool", FAKE_CLAUDE_TOOL: "Bash" } },
    grok: { driver: "grokAgent", config: { cli: cli("fake-acp-cli.ts") },
      environment: { FAKE_ACP_MODE: "permission", FAKE_ACP_DUMP: join(home, "grok") } },
    muse: { driver: "museAgent", config: { cli: cli("fake-msp-cli.ts") },
      environment: { FAKE_MSP_MODE: "approval", FAKE_MSP_DUMP: join(home, "muse"), META_API_KEY: "fixture-meta-key" } },
  } }));
  const modelSelection = { instanceId: "approve", model: "gpt-fake-default" };
  writeFileSync(join(data, "bots.json"), JSON.stringify([{
    id: "here", threadId: "chat", name: "Coach", title: "", description: "", notifications: false, color: "red", unread: false, section: "Work", cwd: join(home, "work"),
    modelSelection, resumeCursors: {}, computer: "off", autoApprove: false, autoReview: "off",
  }]));
  // Both know the model already. As its first news from each, the older pick could win over the one made here.
  const syncedHashes = {};
  markSynced(syncedHashes, { entity: "bot", entityId: "bot", changes: syncedModelFields({ modelSelection }, () => "codex") });
  writeFileSync(join(data, "profile-sync.json"), JSON.stringify({
    workspaceId: loadOrCreateSyncWorkspace(folder, "test"), deviceId, folder, syncChats: true, botMap: { here: "bot" }, syncedHashes,
  }));
  const child = spawnHarness(process.execPath, ["--import", new URL("./testing/approval-pcs.ts", import.meta.url).href, join(root, "server/index.ts")], {
    cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env, HOME: home, USERPROFILE: home, OMB_DATA_DIR: data, OMB_PORT: String(port), OMB_WEBHOOK_PORT: "0",
      OMB_THREAD_SYNC_V2: "1", ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1",
      ORBIT_REMOTE_HOST: hostOf(deviceId), TEST_PEER_PORT: String(other),
    },
  });
  children.push(child);
  child.stdout!.resume();
  child.stderr!.resume();
  const url = "http://127.0.0.1:" + port;
  const link = (online: boolean | "legacy" = true) => new Promise<string>(resolve => {
    const answer = (message: { link?: string }) => {
      if (!message.link) return;
      child.off("message", answer);
      resolve(message.link);
    };
    child.on("message", answer);
    child.send(online === "legacy" ? online : online ? "link" : "unlink");
  });
  const post = (path: string, body: object, headers = {}) => fetch(url + path, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  const bot = async () => {
    // SAFETY: The fixture installs a single bot in each server.
    const result = await (await fetch(url + "/api/bots")).json() as { bots: { id: string; busy: boolean; messages: Message[] }[] };
    return result.bots.find(row => row.id === "here")!;
  };
  const card = async (id: string) => (await bot()).messages.find(row => row.card?.requestId === id)?.card;
  const tap = (requestId: string, behavior: string, byBot = false, headers = {}) =>
    post(byBot ? "/api/bots/here/respond" : "/api/threads/chat/respond", { requestId, behavior }, headers);
  await vi.waitFor(async () => expect((await fetch(url + "/api/health")).ok).toBe(true), { timeout: 30_000 });
  return { home, url, link, post, bot, card, tap, folder, child, id: deviceId, port, dataDir: data, token: await harnessToken(url), tailscale: "",
    decision: () => JSON.parse(readFileSync(dump, "utf8")).decision?.decision,
    runs: () => existsSync(steps) ? readFileSync(steps, "utf8").trim().split("\n").length : 0 };
}

let a: Awaited<ReturnType<typeof pc>>, b: typeof a;
const connect = () => Promise.all([a, b].map(p => vi.waitFor(async () => expect(await p.link()).toBe("connected"), wait)));
beforeAll(async () => {
  const folder = realpathSync(homeFor("approval-sync-"));
  const port = await freePortBlock([0, 1, 2, 3]);
  [a, b] = await Promise.all([pc("home", port, port + 2, folder), pc("laptop", port + 2, port, folder)]);
  await connect();
}, 60_000);

afterAll(async () => {
  await Promise.all(children.map(stopHarness));
  for (const home of homes) removeTestData(home);
}, 30_000);

const pending = async () => (await a.bot()).messages.find(m => m.card?.requestId && !m.card.answered)?.card;
afterEach(async () => {
  if (!a?.child.connected) return;
  const request = await pending();
  if (request) await a.tap(request.requestId!, "deny");
  await vi.waitFor(async () => expect((await a.bot()).busy).toBe(false), wait);
});

async function ask(text = "check this edit") {
  const response = await a.post("/api/bots/here/messages", { text });
  expect(response.status, await response.text()).toBe(202);
  const request = await vi.waitFor(async () => {
    const card = await pending();
    expect(card?.requestId, JSON.stringify((await a.bot()).messages.slice(-2))).toBeTruthy();
    return card!;
  }, wait);
  await vi.waitFor(async () => expect(await b.card(request.requestId!)).toEqual(request), wait);
  return request.requestId!;
}

async function settled(id: string, behavior: string) {
  await vi.waitFor(async () => expect((await a.card(id))?.answered).toBe(behavior), wait);
  await vi.waitFor(async () => expect(await b.card(id)).toEqual(await a.card(id)), wait);
  await vi.waitFor(async () => expect((await a.bot()).busy).toBe(false), wait);
  for (const p of [a, b]) {
    const { messages } = await p.bot();
    const at = messages.findIndex(m => m.card?.requestId === id);
    expect(messages.slice(at).some(m => m.tool?.name.includes("Couldn't deliver"))).toBe(false);
  }
  if (behavior === "answer") return;
  const verdicts = (p: typeof a) => readDecisions(p.dataDir, Number.MAX_SAFE_INTEGER)
    .filter(row => row.requestId === id && row.source === "user").map(row => row.decision);
  await vi.waitFor(() => expect(verdicts(a)).toEqual([behavior === "allow" ? "user-approved" : "user-denied"]), wait);
  expect(verdicts(b)).toEqual([]);
}

it.each(["allow", "deny", "both"])("answers on the PC that asked when tapped on the other PC: %s", async which => {
  const id = await ask();
  const before = a.runs();
  const behavior = which === "deny" ? "deny" : "allow";
  const [response] = await Promise.all([b.tap(id, behavior, which === "deny"), which === "both" && a.tap(id, behavior)]);
  expect(response.ok).toBe(true);
  const receipt = await response.json();
  if (which === "both") expect(receipt).not.toMatchObject({ outcome: "unavailable" });
  else expect(receipt).toMatchObject({ outcome: "forwarded" });
  await settled(id, behavior);
  expect(a.decision()).toBe(behavior === "allow" ? "approved" : "denied");
  expect(a.runs() - before).toBe(behavior === "allow" ? 1 : 0);
  expect(b.runs()).toBe(0);
});

it("keeps the card open while the link is down and sends only the next tap", async () => {
  const id = await ask();
  const before = a.runs();
  try {
    await b.link(false);
    const response = await b.tap(id, "allow");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Wink couldn't reach your PC. Check your connection." });
    for (const p of [a, b]) expect((await p.card(id))?.answered).toBeUndefined();
  } finally {
    await connect();
  }
  await b.tap(id, "deny");
  await settled(id, "deny");
  expect(a.runs()).toBe(before);
});

it("directs the owner to the asking PC when its link only supports questions", async () => {
  await a.link(false);
  try {
    await vi.waitFor(async () => expect(await a.link("legacy")).toBe("connected"), wait);
    const id = await ask();
    const response = await b.tap(id, "allow");
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden" });
    for (const p of [a, b]) expect((await p.card(id))?.answered).toBeUndefined();
    await a.tap(id, "deny");
    await settled(id, "deny");
  } finally {
    await a.link(false);
    await connect();
  }
});

it("keeps engine questions on the asking PC until answered there", async () => {
  const requestId = await ask("choose a layout");
  const reply = { requestId, behavior: "answer", message: "Columns" };
  expect((await b.post("/api/bots/here/respond", reply)).status).toBe(403);
  for (const p of [a, b]) expect((await p.card(requestId))?.answered).toBeUndefined();
  expect((await a.post("/api/bots/here/respond", reply)).ok).toBe(true);
  await settled(requestId, "answer");
});

it("keeps signed-in phones on their own PC for both answer routes", async () => {
  const requestId = await ask();
  const agent = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Mobile/15E148";
  const phone = async (p: typeof a) => {
    const cookie = await signInDevice(p, agent);
    const headers = { host: hostOf(p.id), cookie, "user-agent": agent, "content-type": "application/json" };
    expect((await call(p.port, "GET", "/api/bots", headers)).status).toBe(200);
    return (route: string, behavior: string) => call(p.port, "POST", route, headers, JSON.stringify({ requestId, behavior }));
  };
  const other = await phone(b);
  for (const route of ["/api/bots/here/respond", "/api/threads/chat/respond"]) {
    expect((await other(route, "allow")).status).toBe(403);
  }
  for (const p of [a, b]) expect((await p.card(requestId))?.answered).toBeUndefined();
  const local = await phone(a);
  expect((await local("/api/threads/chat/respond", "deny")).status).toBe(200);
  await settled(requestId, "deny");
});

it("keeps a companion's existing local access without forwarding its taps", async () => {
  const id = await ask();
  const headers = { "x-openmausbot-companion": "1" };
  for (const byBot of [false, true]) expect((await b.tap(id, "allow", byBot, headers)).status).toBe(403);
  for (const p of [a, b]) expect((await p.card(id))?.answered).toBeUndefined();
  expect((await a.tap(id, "deny", false, headers)).ok).toBe(true);
  await settled(id, "deny");
});

it("Stop on the copy leaves the writer's approval actionable", async () => {
  const id = await ask();
  expect((await b.post("/api/bots/here/interrupt", { threadId: "chat" })).ok).toBe(true);
  expect((await b.card(id))?.answered).toBeUndefined();
  await b.tap(id, "deny");
  await settled(id, "deny");
});

it("a second tap on the writer never adds a delivery failure", async () => {
  const id = await ask();
  await a.tap(id, "deny");
  await a.tap(id, "allow");
  await settled(id, "deny");
});

it.each([["claude", "claude-fake"], ["grok", "grok-4.6"], ["muse", "muse-spark-1.3"]])("reaches the open %s permission", async (instanceId, model) => {
  const changed = await fetch(a.url + "/api/bots/here", {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ modelSelection: { instanceId, model } }),
  });
  expect(changed.status, await changed.text()).toBe(200);
  for (const behavior of ["deny", "allow"]) {
    const id = await ask();
    const answer = await b.tap(id, behavior);
    expect(await answer.json()).toMatchObject({ outcome: "forwarded" });
    await settled(id, behavior);
    const allowed = behavior === "allow";
    if (instanceId === "claude") expect(existsSync(join(a.home, "work", "ran-tool.txt"))).toBe(allowed);
    if (instanceId === "grok") expect(JSON.parse(readFileSync(join(a.home, "grok.permission.json"), "utf8")).at(-1)).toBe(allowed ? "allow-once" : "reject");
    if (instanceId === "muse") expect(JSON.parse(readFileSync(join(a.home, "muse.decide.json"), "utf8")).at(-1).params.choiceId).toBe(allowed ? "allow-once" : "deny");
  }
});

it("settles an unreachable card when the owner has removed the PC that asked", async () => {
  const id = await ask();
  await b.link(false);
  await stopHarness(a.child);
  const home = listDevices(b.folder, "laptop", Date.now()).find(device => device.deviceId === "home")!;
  writeDeviceRecord(b.folder, home, Date.now() - 20 * 60_000);
  const removed = await fetch(b.url + "/api/devices/home", { method: "DELETE" });
  expect(removed.status, await removed.text()).toBe(200);
  expect(await (await b.tap(id, "allow")).json()).toMatchObject({ outcome: "unavailable" });
  expect(await b.card(id)).toMatchObject({ answered: "unavailable", dismissed: true });
  expect(b.runs()).toBe(0);
});
