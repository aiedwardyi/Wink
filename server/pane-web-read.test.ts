import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { WEB_READ_PAGE_MARK, WEB_READ_PANE_OWN_TOOL } from "../shared/web-read.ts";
import { mailboxGrant, mailboxScope, paneWebGrant } from "./mailbox.ts";
import { PANE_READS_PER_MINUTE, PANE_WEB_READ_ROUTE, paneReadText, paneWebReadRoute, paneWebReadServes, WEB_JOB_FILE, writeWebJob } from "./pane-web-read.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { createWebReader } from "./web-read.ts";
import type { Transport } from "./web-read-net.ts";

const SECRET = "a".repeat(64);
const SCOPE = { pane: "pane-1", bot: "bot-1", teacher: "chief-1" };
const ARTICLE = "https://news.example/story?id=1&ref=a%20b!";
const WALLED = "https://walled.example/thread";
const GRANT = paneWebGrant(SECRET, SCOPE.pane, SCOPE.bot, SCOPE.teacher);
const html = `<!doctype html><html><head><title>Tides</title></head><body>${"<p>The moon pulls the sea twice a day, so tides rise and fall.</p>".repeat(8)}</body></html>`;
const servers: Server[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  await Promise.all(dirs.splice(0).map((dir) => removeTempDir(dir)));
});

function transport(requests: string[]): Transport {
  return async (url) => {
    requests.push(url.href);
    if (url.pathname === "/robots.txt") return { status: 404, headers: { "content-type": "text/plain" }, body: Buffer.alloc(0), truncated: false };
    if (url.href === ARTICLE) return { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from(html), truncated: false };
    if (url.href === WALLED) return { status: 403, headers: { "content-type": "text/html" }, body: Buffer.from("<html><body>Sign in</body></html>"), truncated: false };
    throw Object.assign(new Error("no fixture"), { code: "ENOTFOUND" });
  };
}

async function pane(job = "") {
  const requests: string[] = [];
  const open = new Set([SCOPE.pane]);
  const reader = createWebReader({ transport: transport(requests), readers: () => [{ botId: "codex-bot", name: "Cody", engine: "codex", busy: false }] });
  const route = paneWebReadRoute(reader, SECRET, async (scope) => scope.bot === SCOPE.bot && open.has(scope.pane), job);
  const server = createServer((req, res) => void route(req, res, new URL(req.url ?? "/", "http://127.0.0.1")));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  const get = async (url: string, headers: Record<string, string> = auth(GRANT)) => {
    const res = await fetch(`http://127.0.0.1:${port}${PANE_WEB_READ_ROUTE}?${new URLSearchParams({ url })}`, { headers });
    return { status: res.status, text: await res.text() };
  };
  return { reader, requests, open, get };
}

const auth = (grant: string, scope = SCOPE) => ({ authorization: `Bearer ${grant}`, "x-orbit-pane": scope.pane, "x-orbit-bot": scope.bot, "x-orbit-teacher": scope.teacher });
const jobAuth = (token: string, pane = "job-scan") => auth(token, { pane, bot: "job", teacher: "job" });

function jobDir() {
  const dir = mkdtempSync(join(tmpdir(), "web-job-"));
  dirs.push(dir);
  return dir;
}

describe("orbit-web pane route", () => {
  it("reads a page for an open pane with the text web_read returns, and never echoes the grant", async () => {
    const p = await pane();
    const res = await p.get(ARTICLE);
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/^status: ok\nroute: fetch\nurl: https:\/\/news\.example\/story\?id=1&ref=a%20b!\n/);
    const bot = await createWebReader({ transport: transport([]) }).read(ARTICLE);
    expect(res.text).toBe(paneReadText(bot));
    expect(res.text).toContain(WEB_READ_PAGE_MARK);
    expect(res.text).toContain("The moon pulls the sea");
    expect(res.text).not.toContain(GRANT);
  });

  it("refuses no grant, the mailbox grant, another pane's grant and another profile's key", async () => {
    const p = await pane();
    expect((await p.get(ARTICLE, {})).status).toBe(401);
    expect((await p.get(ARTICLE, auth(mailboxGrant(SECRET, SCOPE.pane, SCOPE.bot, SCOPE.teacher)))).status).toBe(401);
    expect((await p.get(ARTICLE, auth(paneWebGrant(SECRET, "pane-2", SCOPE.bot, SCOPE.teacher)))).status).toBe(401);
    expect((await p.get(ARTICLE, auth(GRANT, { ...SCOPE, teacher: "bot-1" }))).status).toBe(401);
    const otherProfile = await p.get(ARTICLE, auth(paneWebGrant("b".repeat(64), SCOPE.pane, SCOPE.bot, SCOPE.teacher)));
    expect(otherProfile).toMatchObject({ status: 401, text: expect.stringContaining("stale grant") });
    expect(p.requests).toEqual([]);
  });

  it("keeps the web grant and the mailbox grant apart", () => {
    expect(mailboxScope(auth(GRANT), SECRET).ok).toBe(false);
    expect(mailboxScope(auth(mailboxGrant(SECRET, SCOPE.pane, SCOPE.bot, SCOPE.teacher)), SECRET, paneWebGrant).ok).toBe(false);
    expect(mailboxScope(auth(GRANT), SECRET, paneWebGrant)).toEqual({ ok: true, ...SCOPE });
  });

  it("ends the grant when its pane closes", async () => {
    const p = await pane();
    expect((await p.get(ARTICLE)).status).toBe(200);
    p.open.delete(SCOPE.pane);
    const requests = p.requests.length;
    expect(await p.get("https://news.example/other")).toMatchObject({ status: 403, text: expect.stringContaining("pane is closed") });
    expect(p.requests).toHaveLength(requests);
  });

  it("refuses private targets before any request", async () => {
    const p = await pane();
    const res = await p.get("http://127.0.0.1:8799/api/health");
    expect(res.text).toMatch(/^status: blocked\nroute: refused\n/);
    expect(p.requests).toEqual([]);
  });

  it(`caps a pane at ${PANE_READS_PER_MINUTE} reads a minute`, async () => {
    const p = await pane();
    for (let i = 0; i < PANE_READS_PER_MINUTE; i++) expect((await p.get(ARTICLE)).status).toBe(200);
    expect(await p.get(ARTICLE)).toMatchObject({ status: 429, text: expect.stringContaining("try again in a minute") });
  });

  it("never borrows another bot's reader, never reads its borrowed answer and never replaces it", async () => {
    const p = await pane();
    p.reader.remember(WALLED, "reader:codex", "Thread text a Codex bot read.");
    const res = await p.get(WALLED);
    expect(res.text).toMatch(/^status: blocked\n/);
    expect(res.text).toContain(`next: ${WEB_READ_PANE_OWN_TOOL}`);
    expect(res.text).not.toContain("Thread text a Codex bot read.");
    expect(res.text).not.toContain("Cody");
    expect(p.requests).toContain(WALLED);
    const bot = await p.reader.read(WALLED);
    expect(bot).toMatchObject({ status: "ok", route: "reader:codex" });
    expect(bot.text).toContain("Thread text a Codex bot read.");
  });

  it("shares its real fetches with the bots' cache", async () => {
    const p = await pane();
    await p.get(ARTICLE);
    const bot = await p.reader.read(ARTICLE);
    expect(bot.tried[0]).toMatch(/^step 0 cache/);
  });
});

describe("orbit-web job token", () => {
  it.skipIf(process.platform === "win32")("POSIX: keeps the job token private", () => {
    const dir = jobDir();
    writeWebJob(dir, "http://127.0.0.1:8799");
    expect(statSync(join(dir, WEB_JOB_FILE)).mode & 0o777).toBe(0o600);
  });

  it("is written at each boot and a restart replaces it", () => {
    const dir = jobDir();
    const first = writeWebJob(dir, "http://127.0.0.1:8799");
    const file = join(dir, WEB_JOB_FILE);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ url: "http://127.0.0.1:8799", token: first });
    const second = writeWebJob(dir, "http://127.0.0.1:8799");
    expect(second).toMatch(/^[a-f0-9]{64}$/);
    expect(second).not.toBe(first);
    expect(JSON.parse(readFileSync(file, "utf8")).token).toBe(second);
  });

  it("reads for a job with no open pane, through the pane ladder", async () => {
    const token = writeWebJob(jobDir(), "http://127.0.0.1:8799");
    const p = await pane(token);
    p.open.clear();
    const res = await p.get(ARTICLE, jobAuth(token));
    expect(res.status).toBe(200);
    expect(res.text).toBe(paneReadText(await createWebReader({ transport: transport([]) }).read(ARTICLE)));
    expect(res.text).not.toContain(token);
    expect((await p.get(WALLED, jobAuth(token))).text).toContain(`next: ${WEB_READ_PANE_OWN_TOOL}`);
  });

  it("refuses a wrong token, the token a restart replaced, a pane id and an unset token", async () => {
    const dir = jobDir();
    const old = writeWebJob(dir, "http://127.0.0.1:8799");
    const token = writeWebJob(dir, "http://127.0.0.1:8799");
    const p = await pane(token);
    expect((await p.get(ARTICLE, jobAuth(old))).status).toBe(401);
    expect((await p.get(ARTICLE, jobAuth("b".repeat(64)))).status).toBe(401);
    expect((await p.get(ARTICLE, jobAuth(token, SCOPE.pane))).status).toBe(401);
    expect((await p.get(ARTICLE, jobAuth(token, "job-a b"))).status).toBe(401);
    expect((await p.get(ARTICLE, jobAuth(GRANT))).status).toBe(401);
    expect((await (await pane()).get(ARTICLE, { authorization: "Bearer ", "x-orbit-pane": "job-scan" })).status).toBe(401);
    expect(p.requests).toEqual([]);
  });

  it("opens no other route", () => {
    const token = writeWebJob(jobDir(), "http://127.0.0.1:8799");
    expect(mailboxScope(jobAuth(token), SECRET).ok).toBe(false);
    expect(mailboxScope(jobAuth(token), SECRET, paneWebGrant).ok).toBe(false);
    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    expect(index.match(/writeWebJob\(/g)).toHaveLength(1);
    expect(index).toMatch(/const paneWebRead = paneWebReadRoute\([^\n]*, writeWebJob\(DATA_DIR, /);
  });

  it("is served on this PC only, never to a relay, tailnet or other method", () => {
    expect(paneWebReadServes("GET", PANE_WEB_READ_ROUTE, false, "127.0.0.1:8799")).toBe(true);
    expect(paneWebReadServes("GET", PANE_WEB_READ_ROUTE, false, "localhost:8799")).toBe(true);
    expect(paneWebReadServes("GET", PANE_WEB_READ_ROUTE, true, "127.0.0.1:8799")).toBe(false);
    expect(paneWebReadServes("GET", PANE_WEB_READ_ROUTE, false, "wink.tail1234.ts.net")).toBe(false);
    expect(paneWebReadServes("GET", PANE_WEB_READ_ROUTE, false, "192.168.1.5:8799")).toBe(false);
    expect(paneWebReadServes("GET", PANE_WEB_READ_ROUTE, false, undefined)).toBe(false);
    expect(paneWebReadServes("POST", PANE_WEB_READ_ROUTE, false, "127.0.0.1:8799")).toBe(false);
    expect(paneWebReadServes("GET", "/api/mailbox", false, "127.0.0.1:8799")).toBe(false);
    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    expect(index).toContain("if (paneWebReadServes(method, path, relay, req.headers.host)) return await paneWebRead(req, res, url);");
  });

  it(`caps each job at ${PANE_READS_PER_MINUTE} reads a minute`, async () => {
    const token = writeWebJob(jobDir(), "http://127.0.0.1:8799");
    const p = await pane(token);
    for (let i = 0; i < PANE_READS_PER_MINUTE; i++) expect((await p.get(ARTICLE, jobAuth(token, "job-a"))).status).toBe(200);
    expect(await p.get(ARTICLE, jobAuth(token, "job-a"))).toMatchObject({ status: 429, text: expect.stringContaining("try again in a minute") });
    expect((await p.get(ARTICLE, jobAuth(token, "job-b"))).status).toBe(200);
  });
});
