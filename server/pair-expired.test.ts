import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PhoneAccess } from "./phone-access.ts";
import { PAIRING_TTL_MS } from "./phone-devices.ts";
import { createPhoneRelay } from "./phone-relay/runtime.ts";
import { FakeClock } from "./phone-relay/testing/fake-clock.ts";
import { StatusLog, rig, type Rig } from "./phone-relay/testing/harness.ts";
import { listenLocal } from "./phone-relay/testing/net.ts";
import { isRelayRequest } from "./phone-relay/via.ts";

const PAIR_HTML = readFileSync(new URL("../public/pair.html", import.meta.url), "utf8");
const COMMS = "c".repeat(48);

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

function viaRelay(r: Rig, path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  const host = r.host;
  return new Promise((resolve, reject) => {
    const socket = r.relay.phone(host);
    socket.on("error", reject);
    const req = request(
      { method: init.method ?? "GET", host, path, headers: { host, ...init.headers }, createConnection: () => socket },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          socket.destroy();
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(init.body);
  });
}

async function setup() {
  const r = await rig();
  const staticDir = mkdtempSync(join(tmpdir(), "wink-pair-expired-"));
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><html><body>WINK</body></html>");
  writeFileSync(join(staticDir, "pair.html"), PAIR_HTML);
  const config = { ...r.config };
  const statuses = new StatusLog();
  const clock = new FakeClock();
  const access: PhoneAccess = new PhoneAccess({
    dataDir: r.dataDir,
    env: {},
    staticDir,
    config: () => config,
    saveEnabled: (enabled) => { config.enabled = enabled; },
    onChange: () => statuses.push(access.status()),
    clock,
    start: (relayOptions) => createPhoneRelay(relayOptions, { clock: new FakeClock(), env: {}, connector: r.relay.connector(), ctSource: null, acmeInsecureDirectories: true }),
  });
  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    const relay = isRelayRequest(req);
    let phone = null;
    if (relay) {
      const gate = await access.gate(req, res);
      if (gate.handled) return;
      phone = gate.phone;
    }
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (await access.handle(req, res, path, req.method ?? "GET", req.headers.authorization === `Bearer ${COMMS}`, phone)) return;
    res.writeHead(404);
    res.end();
  };
  const server = createServer(handler);
  const port = await listenLocal(server);
  await access.start(handler);
  await statuses.until((s) => s.state === "connected");
  cleanups.push(async () => {
    await access.stop();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await r.close();
    rmSync(staticDir, { recursive: true, force: true });
  });

  const origin = `https://${r.host}`;
  const local = async (path: string, method = "POST", body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: `Bearer ${COMMS}`, ...(body !== undefined && { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.text() };
  };
  const mint = async (bot?: string) => {
    const res = await local("/api/phone/pairing", "POST", bot ? { bot } : undefined);
    const parsed = JSON.parse(res.body) as { id: string; url: string; code: string };
    return { ...parsed, token: new URL(parsed.url).hash.slice("#k=".length) };
  };
  const pairCookie = async () => {
    const { token } = await mint();
    const res = await viaRelay(r, "/api/phone/pair", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ credential: token, name: "Phone", requestId: randomUUID() }),
    });
    const header = res.headers["set-cookie"];
    return (Array.isArray(header) ? header[0] : header)!.split(";")[0]!;
  };

  /** Loads /pair (plus optional #k=...) through the real relay and runs pair.html's script. */
  const openPair = async (hash: string, opts: { cookie?: string; lang?: string } = {}) => {
    const res = await viaRelay(r, "/pair", { headers: opts.cookie ? { cookie: opts.cookie } : {} });
    if (res.status !== 200) {
      return { status: res.status, location: String(res.headers.location ?? ""), title: "", statusText: "", error: false, formHidden: true, helpHidden: true, openWinkVisible: false, openWinkText: "", openWinkHref: "", replacedTo: null as string | null };
    }
    const win = new Window({ url: `${origin}/pair${hash}`, settings: { navigator: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" } } });
    let replacedTo: string | null = null;
    Object.defineProperty(win.navigator, "language", { value: opts.lang ?? "en-US", configurable: true });
    win.location.replace = ((url: string) => { replacedTo = String(url); }) as typeof win.location.replace;
    const pending: Promise<unknown>[] = [];
    win.fetch = ((input: string | URL, init?: RequestInit) => {
      const path = typeof input === "string" ? input : input.toString();
      const work = viaRelay(r, path, {
        method: init?.method ?? "GET",
        headers: {
          origin,
          ...(init?.headers ? Object.fromEntries(new Headers(init.headers).entries()) : {}),
          ...(opts.cookie ? { cookie: opts.cookie } : {}),
        },
        body: typeof init?.body === "string" ? init.body : undefined,
      }).then((reply) => new Response(reply.body, { status: reply.status, headers: { "content-type": String(reply.headers["content-type"] ?? "application/json") } }));
      pending.push(work);
      return work;
    }) as unknown as typeof win.fetch;

    // Strip the script before parsing, then run it directly against our stubbed window.
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(res.body);
    win.document.write(res.body.replace(/<script>[\s\S]*?<\/script>/, ""));
    win.document.close();
    if (scriptMatch) win.eval(scriptMatch[1]!);
    const statusEl = win.document.getElementById("status");
    const formEl = win.document.getElementById("form");
    const helpEl = win.document.getElementById("help");
    const openWinkEl = win.document.getElementById("open-wink");
    await vi.waitFor(async () => {
      if (pending.length) await Promise.all(pending.splice(0));
      expect(Boolean(replacedTo || statusEl?.classList.contains("error"))).toBe(true);
    });
    if (pending.length) await Promise.all(pending.splice(0));
    const out = {
      status: res.status,
      location: "",
      title: win.document.getElementById("title")?.textContent?.trim() ?? "",
      statusText: statusEl?.textContent?.trim() ?? "",
      error: statusEl?.classList.contains("error") ?? false,
      formHidden: formEl?.hasAttribute("hidden") ?? true,
      helpHidden: helpEl?.hasAttribute("hidden") ?? true,
      openWinkVisible: Boolean(openWinkEl && !openWinkEl.hasAttribute("hidden")),
      openWinkText: openWinkEl?.textContent?.trim() ?? "",
      openWinkHref: openWinkEl?.getAttribute("href") ?? "",
      replacedTo,
    };
    await win.happyDOM.close();
    return out;
  };

  return { clock, local, mint, pairCookie, openPair };
}

describe("FL-011: expired, used, and cancelled QR scans on signed-in and unsigned-in phones", () => {
  it.each([
    { lang: "en-US", expiredText: "That code expired or was already used.", wrongText: "That code is not right.", openWink: "Open Wink" },
    { lang: "ko-KR", expiredText: "코드가 만료되었거나 이미 사용되었습니다.", wrongText: "코드가 맞지 않습니다.", openWink: "Wink 열기" },
  ])("tells a signed-in phone ($lang) when a scanned QR code is expired, used, or cancelled and offers a button back into Wink", async ({ lang, expiredText, wrongText, openWink }) => {
    const w = await setup();
    const cookie = await w.pairCookie();

    // 1. Expired QR code
    const expired = await w.mint("nova");
    w.clock.advance(PAIRING_TTL_MS);
    const onExpired = await w.openPair(`#k=${expired.token}`, { cookie, lang });
    expect(onExpired.status).toBe(200);
    expect(onExpired.error).toBe(true);
    expect(onExpired.statusText).toContain(expiredText);
    expect(onExpired.openWinkVisible).toBe(true);
    expect(onExpired.openWinkText).toBe(openWink);
    expect(onExpired.openWinkHref).toBe("/");
    expect(onExpired.formHidden).toBe(true);

    // 2. Used QR code (minted, redeemed once, then scanned again)
    const used = await w.mint("nova");
    const ok = await w.openPair(`#k=${used.token}`, { cookie, lang });
    expect(ok.replacedTo).toContain("bot=nova");
    const onUsed = await w.openPair(`#k=${used.token}`, { cookie, lang });
    expect(onUsed.status).toBe(200);
    expect(onUsed.error).toBe(true);
    expect(onUsed.statusText).toContain(expiredText);
    expect(onUsed.openWinkVisible).toBe(true);
    expect(onUsed.openWinkText).toBe(openWink);
    expect(onUsed.openWinkHref).toBe("/");

    // 3. Cancelled QR code (closed on PC, and replaced by a newer code on PC)
    const cancelled = await w.mint("nova");
    expect((await w.local("/api/phone/pairing", "DELETE", { id: cancelled.id })).status).toBe(200);
    const onCancelled = await w.openPair(`#k=${cancelled.token}`, { cookie, lang });
    expect(onCancelled.status).toBe(200);
    expect(onCancelled.error).toBe(true);
    expect(onCancelled.statusText).toContain(expiredText);
    expect(onCancelled.openWinkVisible).toBe(true);
    expect(onCancelled.openWinkHref).toBe("/");

    const stale = await w.mint("nova");
    await w.mint("mira");
    const onReplaced = await w.openPair(`#k=${stale.token}`, { cookie, lang });
    expect(onReplaced.status).toBe(200);
    expect(onReplaced.error).toBe(true);
    expect(onReplaced.statusText).toContain(wrongText);
    expect(onReplaced.openWinkVisible).toBe(true);
    expect(onReplaced.openWinkText).toBe(openWink);
    expect(onReplaced.openWinkHref).toBe("/");

    // 4. Bare /pair visit with no QR fragment still returns straight to Wink.
    const bare = await w.openPair("", { cookie, lang });
    expect(bare.replacedTo).toBe("/");
  });

  it("gives an unsigned-in phone the same honest sentence and the way to enter a new code", async () => {
    const w = await setup();
    const expired = await w.mint("nova");
    w.clock.advance(PAIRING_TTL_MS);

    const view = await w.openPair(`#k=${expired.token}`, { lang: "en-US" });
    expect(view.status).toBe(200);
    expect(view.error).toBe(true);
    expect(view.statusText).toContain("That code expired or was already used.");
    expect(view.formHidden).toBe(false);
    expect(view.helpHidden).toBe(false);
    expect(view.openWinkVisible).toBe(false);
  });
});
