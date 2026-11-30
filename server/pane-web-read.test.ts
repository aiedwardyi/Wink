import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { WEB_READ_PAGE_MARK, WEB_READ_PANE_OWN_TOOL } from "../shared/web-read.ts";
import { mailboxGrant, mailboxScope, paneWebGrant } from "./mailbox.ts";
import { PANE_READS_PER_MINUTE, PANE_WEB_READ_ROUTE, paneReadText, paneWebReadRoute } from "./pane-web-read.ts";
import { createWebReader } from "./web-read.ts";
import type { Transport } from "./web-read-net.ts";

const SECRET = "a".repeat(64);
const SCOPE = { pane: "pane-1", bot: "bot-1", teacher: "chief-1" };
const ARTICLE = "https://news.example/story?id=1&ref=a%20b!";
const WALLED = "https://walled.example/thread";
const GRANT = paneWebGrant(SECRET, SCOPE.pane, SCOPE.bot, SCOPE.teacher);
const html = `<!doctype html><html><head><title>Tides</title></head><body>${"<p>The moon pulls the sea twice a day, so tides rise and fall.</p>".repeat(8)}</body></html>`;
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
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

async function pane() {
  const requests: string[] = [];
  const open = new Set([SCOPE.pane]);
  const reader = createWebReader({ transport: transport(requests), readers: () => [{ botId: "codex-bot", name: "Cody", engine: "codex", busy: false }] });
  const route = paneWebReadRoute(reader, SECRET, async (scope) => scope.bot === SCOPE.bot && open.has(scope.pane));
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
