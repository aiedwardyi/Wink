// Boots the real server on the fake agy with a sign-in still saved, and reads what chat, the engine list and the Usage board each say.
import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { waitForExit } from "./testing/cleanup.ts";
import { spawnHarness as spawn, harnessFetch as fetch } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");
// agy 1.5.10's real answer to a turn with no sign-in it could read.
const SIGNED_OUT: string = JSON.parse(JSON.parse(readFileSync(new URL("../test/fixtures/recorded/antigravity/print-signed-out.json", import.meta.url), "utf8")).reply.stdout).result.error;
// agy's own lines, read out of the agy 1.5.10 binary; the link is a stand-in for the one Google sends.
const NOT_ELIGIBLE = "This account is not eligible for Antigravity. Please verify your account in your browser to continue: https://accounts.google.com/signin/continue?sarp=1";

let child: ChildProcess;
let home: string;
let port = 0;
let stderr = "";
let agyAnswer = "";
const origin = () => `http://127.0.0.1:${port}`;

type Body = { name: string } | { modelSelection: { instanceId: string; model: string } } | { text: string; threadId?: string; actedAt?: number };
const api = async (method: "GET" | "POST" | "PATCH", path: string, body?: Body) => {
  const init: RequestInit = { method };
  if (body) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${origin()}${path}`, init);
  return { status: res.status, body: await res.json() };
};

const toolSchema = z.object({ name: z.string(), ok: z.boolean().optional(), signIn: z.boolean().optional(), accountRefused: z.boolean().optional() }).passthrough();
const messageSchema = z.object({ id: z.string(), role: z.string(), kind: z.string(), text: z.string().optional(), tool: toolSchema.optional() }).passthrough();
const instanceSchema = z.object({ instanceId: z.string(), snapshot: z.object({ authenticated: z.boolean().optional(), account: z.string().optional() }).passthrough() }).passthrough();
const boardSchema = z.object({ engines: z.array(z.object({ engine: z.string(), accounts: z.array(z.object({ signIn: z.string() }).passthrough()) }).passthrough()) }).passthrough();

const gemini = async (query = "") =>
  z.object({ instances: z.array(instanceSchema) }).parse((await api("GET", `/api/instances${query}`)).body).instances.find((row) => row.instanceId === "gemini")!.snapshot;
const usageSignIn = async () =>
  boardSchema.parse((await api("GET", "/api/usage/board")).body).engines.find((row) => row.engine === "gemini")?.accounts.map((account) => account.signIn);

/** agy logging a sign-in at `at`, in the log of a run that started then. */
function agySignedIn(at: Date) {
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  const day = `${pad(at.getMonth() + 1)}${pad(at.getDate())}`;
  const time = [at.getHours(), at.getMinutes(), at.getSeconds()].map((value) => pad(value)).join(":");
  const logs = join(home, ".gemini", "antigravity-cli", "log");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, `cli-${at.getFullYear()}${day}_${time.replaceAll(":", "")}.log`),
    `I${day} ${time}.${pad(at.getMilliseconds(), 3)}000       1 server_oauth.go:221] applyAuthResult: email=ed@example.com, authMethod=consumer, quotaProject=\n`);
}

let bot = { id: "", threadId: "" };
const messages = async () => z.object({ messages: z.array(messageSchema) }).parse((await api("GET", `/api/threads/${bot.threadId}/messages`)).body).messages;

/** One message to a new Gemini bot whose agy answers `error`; resolves with the error row's tool. */
async function failedTurn(error: string) {
  writeFileSync(agyAnswer, error);
  bot = z.object({ bot: z.object({ id: z.string(), threadId: z.string() }).passthrough() }).parse((await api("POST", "/api/bots", { name: "Nova" })).body).bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "gemini", model: "gemini-4-neon-medium" } })).status).toBe(200);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hi", threadId: bot.threadId, actedAt: Date.now() })).status).toBeLessThan(300);
  return vi.waitFor(async () => {
    const row = (await messages()).find((message) => message.kind === "activity" && message.tool?.ok === false);
    if (!row?.tool) throw new Error("no error row yet");
    return row.tool;
  }, { timeout: 20_000, interval: 150 });
}

/** Retry as the chat's button sends it: the same message again through the edit route; agy answers `error`, or a reply when empty. */
async function retry(error: string) {
  writeFileSync(agyAnswer, error);
  const asked = (await messages()).find((message) => message.role === "user")!;
  expect((await api("POST", `/api/bots/${bot.id}/messages/${asked.id}/edit`, { text: "hi" })).status).toBeLessThan(300);
  const row = await vi.waitFor(async () => {
    const found = (await messages()).find((message) => error ? message.tool?.accountRefused : message.role === "bot" && message.text?.includes("done from fake agy"));
    if (!found) throw new Error("no answer yet");
    return found;
  }, { timeout: 20_000, interval: 150 });
  await vi.waitFor(async () => {
    const bots = z.object({ bots: z.array(z.object({ id: z.string(), busy: z.boolean().optional() }).passthrough()) }).parse((await api("GET", "/api/bots?messages=0")).body).bots;
    expect(bots.find((each) => each.id === bot.id)?.busy).toBeFalsy();
  }, { timeout: 10_000, interval: 100 });
  return row;
}

/** A sign-in agy logged just now, then agy's signed-out answer to a turn. */
async function refusedSignIn() {
  agySignedIn(new Date());
  expect((await gemini("?refresh=1")).authenticated).toBe(true);
  expect((await failedTurn(SIGNED_OUT)).signIn).toBe(true);
  expect((await gemini()).authenticated).toBe(false);
  expect(await usageSignIn()).toEqual(["signed-out"]);
}

async function boot() {
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: { ...process.env, HOME: home, USERPROFILE: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1) },
    windowsHide: true,
  });
  child.stderr?.on("data", (chunk) => {
    stderr += chunk;
  });
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      const res = await fetch(`${origin()}/api/health`);
      if (res.ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

beforeAll(async () => {
  port = await freePortBlock([0, 1]);
  home = createFixtureHome("omb-gemini-signin-route-");
  agyAnswer = join(home, "agy-answer.txt");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: { gemini: {
    driver: "antigravityAgent", displayName: "Fixture Gemini", environment: { FAKE_AGY_RESULT_ERROR_FILE: agyAnswer },
    config: { cli: join(SERVER_DIR, "testing", "fake-agy-cli.ts"), fullAuto: true },
  } } }));
  // A saved sign-in agy's token file holds, and the sign-in agy logged an hour ago.
  mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "not-a-token");
  agySignedIn(new Date(Date.now() - 3_600_000));
  await boot();
}, 30_000);

afterAll(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  removeTestData(home);
});

describe("Gemini with a saved sign-in agy will not use", () => {
  it("an account Google refuses: the row carries agy's words, and Gemini stays signed in everywhere", { timeout: 60_000 }, async () => {
    expect(await gemini("?refresh=1")).toMatchObject({ authenticated: true, account: "ed@example.com" });
    const tool = await failedTurn(NOT_ELIGIBLE);
    expect(tool).toMatchObject({ name: `error: ${NOT_ELIGIBLE}`, accountRefused: true });
    expect(tool.signIn).toBeUndefined();
    expect(await gemini("?refresh=1")).toMatchObject({ authenticated: true, account: "ed@example.com" });
  });

  it("agy's signed-out answer: chat, the engine list and Usage all say signed out, until agy signs in again", { timeout: 60_000 }, async () => {
    const tool = await failedTurn(SIGNED_OUT);
    expect(tool).toMatchObject({ name: `error: ${SIGNED_OUT}`, signIn: true });
    expect(tool.accountRefused).toBeUndefined();
    // The list a page load reads says so at once; no check has run since.
    expect((await gemini()).authenticated).toBe(false);
    for (const query of ["?refresh=1", "?rescan=1"]) {
      const shown = await gemini(query);
      expect([shown.authenticated, shown.account]).toEqual([false, undefined]);
    }
    expect(await usageSignIn()).toEqual(["signed-out"]);
    agySignedIn(new Date());
    expect(await gemini("?refresh=1")).toMatchObject({ authenticated: true, account: "ed@example.com" });
    await vi.waitFor(async () => expect(await usageSignIn()).toEqual(["ready"]), { timeout: 10_000, interval: 150 });
  });

  it("a Retry that goes through: the engine list and Usage say signed in, with no check", { timeout: 60_000 }, async () => {
    await refusedSignIn();
    await retry("");
    expect((await gemini()).authenticated).toBe(true);
    expect(await usageSignIn()).toEqual(["ready"]);
  });

  it("a Retry Google refuses: the account is signed in, so nothing says signed out", { timeout: 60_000 }, async () => {
    await refusedSignIn();
    const row = await retry(NOT_ELIGIBLE);
    expect(row.tool).toMatchObject({ name: `error: ${NOT_ELIGIBLE}`, accountRefused: true });
    expect(row.tool?.signIn).toBeUndefined();
    expect((await gemini()).authenticated).toBe(true);
    expect(await usageSignIn()).toEqual(["ready"]);
    expect((await gemini("?refresh=1")).authenticated).toBe(true);
  });

  it("a refused sign-in stays refused when Wink opens again, until agy signs in again", { timeout: 90_000 }, async () => {
    await refusedSignIn();
    await waitForExit(child, { signal: "SIGTERM" });
    port = await freePortBlock([0, 1]);
    await boot();
    expect((await gemini("?refresh=1")).authenticated).toBe(false);
    expect(await usageSignIn()).toEqual(["signed-out"]);
    agySignedIn(new Date());
    expect((await gemini("?refresh=1")).authenticated).toBe(true);
  });
});
