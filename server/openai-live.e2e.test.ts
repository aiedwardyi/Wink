// The OpenAI voice route in the real server, with a stand-in for OpenAI: who may open a call, and that no session is left open.
import type { ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { on } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import type { JsonValue } from "./schema.ts";
import { signTicket } from "../shared/relay-protocol.ts";
import { loadOrCreateIdentity, writeTicket } from "./phone-relay/store.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { harnessFetch, spawnHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { openSse } from "./testing/sse.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const OWNER = createHash("sha256").update("placeholder").digest("hex");
const SDP = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
const LIVE = "https://api.openai.com/v1/live/sessions";
let home = "";
let origin = "";
let output = "";
let child: ChildProcess | undefined;
let bot: { id: string; threadId: string };
let calls = 0;

// Every request the server makes to OpenAI is written down here and goes nowhere.
const STUB = `
import { channel } from "node:diagnostics_channel";
import { appendFileSync, existsSync } from "node:fs";
channel("http.server.request.start").subscribe(({ request, response }) => {
  if (request.url.endsWith("/call/openai")) response.once("close", () => {
    if (!response.writableFinished) process.send("offer closed");
  });
});
const real = globalThis.fetch;
let made = 0;
globalThis.fetch = async (input, init) => {
  const url = String(input?.url ?? input);
  if (!url.includes("openai.com")) return real(input, init);
  appendFileSync(process.env.VOICE_LOG, JSON.stringify(url) + "\\n");
  if (!url.endsWith("/sessions")) return new Response(null, { status: 200 });
  while (existsSync(process.env.VOICE_LOG + ".hold")) await new Promise(resolve => setImmediate(resolve));
  return Response.json({ session: { id: "ses-secret-" + ++made }, transport: { type: "webrtc", sdp: ${JSON.stringify(SDP)} } });
};
`;
const log = () => join(home, "openai.log");
const membership = () => join(home, ".orbit", "team-report-drafts", "membership.json");
const enroll = () => writeFileSync(membership(), JSON.stringify({ owner: OWNER }));
const asked = (): string[] => existsSync(log()) ? readFileSync(log(), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
const hungUp = () => asked().filter(url => url.endsWith("/hangup"));
const hold = (on: boolean) => on ? writeFileSync(log() + ".hold", "") : rmSync(log() + ".hold", { force: true });
const send = (path: string, body: JsonValue, init: RequestInit = {}) =>
  harnessFetch(origin + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), ...init });
const botSchema = z.object({ id: z.string(), threadId: z.string() });
const makeBot = async () => {
  const made: unknown = await (await send("/api/bots", { name: "Sample " + calls })).json();
  bot = z.object({ bot: botSchema }).safeParse(made).data?.bot ?? botSchema.parse(made);
};
const offered = async () => z.object({ liveCall: z.object({ openaiTrial: z.boolean().optional() }) })
  .parse(await (await harnessFetch(origin + "/api/config")).json()).liveCall.openaiTrial;
const offer = (init?: RequestInit) => {
  const callId = "c-" + String(++calls).padStart(12, "0");
  return { callId, reply: send(`/api/bots/${bot.id}/call/openai`, { threadId: bot.threadId, sdp: SDP, callId }, init) };
};

beforeAll(async () => {
  home = createFixtureHome("openai-live-");
  const dir = join(home, ".orbit");
  mkdirSync(join(dir, "team-report-drafts"), { recursive: true });
  const id = loadOrCreateIdentity(dir);
  const now = Math.floor(Date.now() / 1000);
  writeTicket(dir, signTicket({ label: id.label, pk: id.pk, iat: now, exp: now + 7200 }, generateKeyPairSync("ed25519").privateKey));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ imageGen: { key: "fixture-key" }, phoneRelay: { base: "wink-check.invalid", enabled: true } }));
  const stub = join(home, "stub.mjs");
  writeFileSync(stub, STUB);
  const port = await freePortBlock([0, 1]);
  origin = "http://127.0.0.1:" + port;
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1), WINK_TEAM_OWNER: OWNER, VOICE_LOG: log() };
  delete env.WINK_OPENAI_LIVE;
  child = spawnHarness(process.execPath, ["--import", pathToFileURL(stub).href, fileURLToPath(new URL("./index.ts", import.meta.url))], { env, windowsHide: true });
  child.stdout?.on("data", chunk => { output += chunk; });
  child.stderr?.on("data", chunk => { output += chunk; });
  await vi.waitFor(async () => expect((await harnessFetch(origin + "/api/health")).ok).toBe(true), { timeout: 30_000, interval: 100 });
  await makeBot();
}, 60_000);

afterAll(async () => {
  hold(false);
  if (child?.connected) child.send("shutdown");
  await waitForExit(child);
  removeTestData(home);
});

it("refuses someone outside the team and sends OpenAI nothing", async () => {
  expect(await offered()).toBeUndefined();
  const { reply } = offer();
  expect((await reply).status).toBe(403);
  expect(asked()).toEqual([]);
});

it("opens a team member's call and never shows the session's id", async () => {
  enroll();
  expect(await offered()).toBe(true);
  const { callId, reply } = offer();
  const response = await reply;
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ sdp: SDP });
  expect(asked()).toEqual([LIVE]);
  await send(`/api/bots/other/call/openai/end`, { callId });
  expect(hungUp()).toEqual([]);
  await send(`/api/bots/${bot.id}/call/openai/end`, { callId });
  await send(`/api/bots/${bot.id}/call/openai/end`, { callId });
  await vi.waitFor(() => expect(hungUp()).toEqual([LIVE + "/ses-secret-1/hangup"]));
});

it.each(["End is pressed", "the page goes away", "the bot is deleted", "access is taken away"])("hangs up at OpenAI when %s while the call connects", async why => {
  enroll();
  const before = asked().length;
  const ended = hungUp().length;
  hold(true);
  const page = new AbortController();
  const { callId, reply } = offer({ signal: page.signal });
  const status = reply.then(response => response.status, () => "gone");
  await vi.waitFor(() => expect(asked()).toHaveLength(before + 1));
  if (why === "End is pressed") await send(`/api/bots/${bot.id}/call/openai/end`, { callId });
  if (why === "the page goes away") {
    const messages = on(child!, "message");
    page.abort();
    for await (const [message] of messages) if (message === "offer closed") break;
  }
  if (why === "the bot is deleted") await harnessFetch(origin + "/api/bots/" + bot.id, { method: "DELETE" });
  if (why === "access is taken away") rmSync(membership());
  hold(false);
  expect(await status).toBe(why === "the page goes away" ? "gone" : 409);
  await vi.waitFor(() => expect(hungUp()).toHaveLength(ended + 1));
  expect(hungUp().at(-1)).toBe(LIVE + "/ses-secret-" + (before - ended + 1) + "/hangup");
  if (why === "the bot is deleted") await makeBot();
});

it("ends the call on one device once the person calls on another, also for a page that was away", async () => {
  enroll();
  const awake = await openSse(origin + "/api/events");
  const phone = offer();
  expect((await phone.reply).status).toBe(200);
  const ended = hungUp().length;
  const desktop = offer();
  expect((await desktop.reply).status).toBe(200);
  const taken = (frame: { kind?: string; callId?: string }) => frame.kind === "voice.taken" && frame.callId === phone.callId;
  await awake.until(taken, 5_000);
  const back = await openSse(origin + "/api/events");
  await back.until(taken, 5_000);
  // The phone says no goodbye, so the server hangs up for it.
  await vi.waitFor(() => expect(hungUp()).toHaveLength(ended + 1), { timeout: 10_000 });
  expect([...awake.frames, ...back.frames].some(frame => frame.kind === "voice.taken" && frame.callId === desktop.callId)).toBe(false);
  await send(`/api/bots/${bot.id}/call/openai/end`, { callId: desktop.callId });
  awake.close();
  back.close();
}, 30_000);

it("hangs up a running call when access is taken away", async () => {
  enroll();
  const { reply } = offer();
  expect((await reply).status).toBe(200);
  const ended = hungUp().length;
  rmSync(membership());
  await harnessFetch(origin + "/api/phone-relay", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) });
  await vi.waitFor(() => expect(hungUp()).toHaveLength(ended + 1), { timeout: 10_000 });
});

it("logs neither the key nor a session's id", () => {
  expect(output).not.toMatch(/ses-secret|fixture-key/);
});
