// Remote-mode gates without booting the harness: key file, handshake
// compare, cookie minting, and the Host/Origin/API checks index.ts wires in.
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import * as atomic from "./atomic.ts";
import { sendStaticFile } from "./compression.ts";
import {
  apiRequestAuthorized,
  autoRemoteHost,
  buildRemoteSetCookie,
  hostMatchesRemote,
  initRemoteAccess,
  loadOrCreateRemoteKeys,
  originAllowedByRemote,
  remoteCookieAuthorized,
  remoteKeyMatches,
  remoteLinkUrl,
  remoteHostRetry,
  resolveRemoteHost,
  RemoteSignIns,
  type RemoteSetup,
} from "./remote-access.ts";
import { PHONES_FILE, PhoneDevices } from "./phone-devices.ts";
import { FakeClock } from "./phone-relay/testing/fake-clock.ts";
import { createTempDirs } from "./testing/cleanup.ts";

const temps = createTempDirs();
afterAll(() => temps.remove());
afterEach(() => vi.restoreAllMocks());

const HOST = "home.tail1234.ts.net";
const freshDir = () => temps.make(join(tmpdir(), "orbit-remote-"));
const DAY_MS = 24 * 60 * 60_000;
const OLD_KEY = "a".repeat(64);
/** A PC whose phones were linked while all of them shared one key. */
function sharedDir() {
  const dir = freshDir();
  writeFileSync(join(dir, "remote-key.json"), JSON.stringify({ key: OLD_KEY }));
  return dir;
}
/** Nothing can be saved until the returned function runs. */
function diskFull() {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const spy = vi.spyOn(atomic, "writeFileAtomic").mockImplementation(() => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); });
  return () => spy.mockRestore();
}
const value = (setCookie: string | undefined) => /^orbit_remote=([^;]*)/.exec(setCookie ?? "")?.[1] ?? "";

/** One PC's sign-ins over its real files; `restart` reads them again. */
function world(dir = freshDir(), clock = new FakeClock(1_800_000_000_000)) {
  const phones = new PhoneDevices(dir, clock);
  const onLink = vi.fn();
  const signIns = new RemoteSignIns(dir, {
    tailnetPhone: (token) => phones.authenticate(token, "wkt_")?.phone ?? null,
    admitTailnet: (name, token, unsaved) => phones.admit(name, "tailnet", undefined, token, unsaved).ok,
    signOutTailnet: () => { for (const phone of phones.list()) if (phone.tailnet) phones.revoke(phone.id); },
  }, onLink, () => clock.now());
  signIns.use({ keys: loadOrCreateRemoteKeys(dir, clock.now()) });
  const open = (token: string, app = true) => signIns.open(`theme=dark; orbit_remote=${token}`, app);
  const move = () => value(signIns.pageCookie(open(OLD_KEY, false)!, {}));
  const link = (headers = {}) => {
    const token = value(signIns.redeem(signIns.linkKey ?? null, headers));
    open(token);
    return token;
  };
  return { dir, clock, phones, signIns, onLink, open, move, link, restart: () => world(dir, clock) };
}

describe("remote access", () => {
  it("stays off without ORBIT_REMOTE_HOST", () => {
    expect(resolveRemoteHost({})).toBeUndefined();
    expect(resolveRemoteHost({ ORBIT_REMOTE_HOST: "   " })).toBeUndefined();
    expect(resolveRemoteHost({ ORBIT_REMOTE_HOST: `https://${HOST}/` })).toBeUndefined();
    expect(hostMatchesRemote(HOST, undefined)).toBe(false);
    expect(originAllowedByRemote(`https://${HOST}`, undefined)).toBe(false);
    expect(remoteCookieAuthorized("orbit_remote=abc", undefined)).toBe(false);
    expect(apiRequestAuthorized(false, "orbit_remote=abc", undefined)).toBe(false);
  });

  it("rejects a wrong or missing handshake key", () => {
    const { key } = loadOrCreateRemoteKeys(freshDir());
    expect(remoteKeyMatches("0".repeat(64), key)).toBe(false);
    expect(remoteKeyMatches(undefined, key)).toBe(false);
    expect(remoteKeyMatches(null, key)).toBe(false);
    expect(remoteKeyMatches("", key)).toBe(false);
    expect(remoteCookieAuthorized("orbit_remote=wrong", key)).toBe(false);
    expect(remoteCookieAuthorized(undefined, key)).toBe(false);
  });

  it("mints a cookie on the correct key that authorizes /api/*", () => {
    const { key } = loadOrCreateRemoteKeys(freshDir());
    expect(remoteKeyMatches(key, key)).toBe(true);
    const setCookie = buildRemoteSetCookie(key);
    expect(setCookie).toContain(`orbit_remote=${key}`);
    for (const attr of ["Path=/", "Max-Age=2592000", "HttpOnly", "Secure", "SameSite=Lax"]) {
      expect(setCookie).toContain(attr);
    }
    expect(remoteCookieAuthorized(`theme=dark; orbit_remote=${key}`, key)).toBe(true);
    expect(apiRequestAuthorized(false, `orbit_remote=${key}`, key)).toBe(true);
  });

  it("keeps the local boot-token path working", () => {
    const { key } = loadOrCreateRemoteKeys(freshDir());
    expect(apiRequestAuthorized(true, undefined, key)).toBe(true);
    expect(apiRequestAuthorized(true, undefined, undefined)).toBe(true);
    expect(apiRequestAuthorized(false, undefined, key)).toBe(false);
  });

  it("keeps phone link setup on the desktop", () => {
    const { key } = loadOrCreateRemoteKeys(freshDir());
    expect(apiRequestAuthorized(true, undefined, key, "/api/remote-link")).toBe(true);
    expect(apiRequestAuthorized(false, `orbit_remote=${key}`, key, "/api/remote-link")).toBe(false);
  });

  it("refuses the cookie alone on the terminal bridge route", () => {
    const { key } = loadOrCreateRemoteKeys(freshDir());
    expect(apiRequestAuthorized(false, `orbit_remote=${key}`, key, "/api/internal/terminal-bridge")).toBe(false);
    expect(apiRequestAuthorized(true, `orbit_remote=${key}`, key, "/api/internal/terminal-bridge")).toBe(true);
    expect(apiRequestAuthorized(false, `orbit_remote=${key}`, key, "/api/internal/agents")).toBe(false);
    expect(apiRequestAuthorized(false, `orbit_remote=${key}`, key, "/api/internal/call-api")).toBe(false);
    expect(apiRequestAuthorized(true, `orbit_remote=${key}`, key, "/api/internal/call-api")).toBe(true);
  });

  it("lets the remote cookie drive the desktop updater", () => {
    const { key } = loadOrCreateRemoteKeys(freshDir());
    for (const path of ["/api/update/state", "/api/update/check", "/api/update/download", "/api/update/install"]) {
      expect(apiRequestAuthorized(false, `orbit_remote=${key}`, key, path)).toBe(true);
      expect(apiRequestAuthorized(false, "orbit_remote=wrong", key, path)).toBe(false);
      expect(apiRequestAuthorized(false, undefined, key, path)).toBe(false);
    }
  });

  it("lets the remote cookie read a bot terminal snapshot", () => {
    const { key } = loadOrCreateRemoteKeys(freshDir());
    expect(apiRequestAuthorized(false, `orbit_remote=${key}`, key, "/api/bots/bot-1/terminal")).toBe(true);
    expect(apiRequestAuthorized(true, undefined, key, "/api/bots/bot-1/terminal")).toBe(true);
    expect(apiRequestAuthorized(false, undefined, key, "/api/bots/bot-1/terminal")).toBe(false);
  });

  it("re-mints the cookie on a shell load it authorizes", async () => {
    const { signIns, link } = world();
    const key = link();
    const staticDir = freshDir();
    writeFileSync(join(staticDir, "index.html"), "<!doctype html>");
    const server = createServer((req, res) => {
      const signIn = signIns.open(req.headers.cookie);
      const cookie = signIn && signIns.pageCookie(signIn, req.headers);
      if (cookie) res.setHeader("set-cookie", cookie);
      sendStaticFile(res, join(staticDir, "index.html"), "/", "text/html");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      // SAFETY: a TCP listen reports an AddressInfo, never a pipe name.
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      const load = async (cookie?: string) => (await fetch(url, cookie ? { headers: { cookie } } : {})).headers.get("set-cookie");
      expect(await load(`theme=dark; orbit_remote=${key}`)).toBe(buildRemoteSetCookie(key));
      expect(await load("orbit_remote=wrong")).toBeNull();
      expect(await load()).toBeNull();
    } finally {
      server.close();
    }
    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const shell = index.slice(index.indexOf("if (method === \"GET\" && !path.startsWith(\"/api/\") && STATIC_DIR)"));
    expect(shell).toContain("const cookie = remote && remoteSignIns.pageCookie(remote, req.headers);");
    expect(shell).toContain("if (safe === \"/index.html\") shellCookie();");
    expect(shell).toContain("shellCookie();\n          return sendStaticFile(res, join(STATIC_DIR, \"index.html\")");
  });

  it("uses a link up only once its phone is back, and lists it by what its browser runs on", () => {
    const { signIns, phones, onLink, open } = world();
    const key = signIns.linkKey!;
    const preview = signIns.redeem(key, {});
    const first = value(signIns.redeem(key, { "user-agent": "Mozilla/5.0 (Linux; Android 15; Pixel 9) Mobile", "accept-language": "ko-KR,ko" }));
    expect(value(preview)).toMatch(/^wkt_/);
    expect(signIns.linkKey).toBe(key);
    expect(phones.list()).toEqual([]);
    expect(open(first)?.phone?.name).toBe("Android 휴대폰");
    expect(onLink).toHaveBeenCalledOnce();
    expect(signIns.linkKey).not.toBe(key);
    expect(signIns.redeem(key, {})).toBeUndefined();
    expect(phones.list()).toHaveLength(1);
    for (const [agent, name] of [["iPhone; CPU iPhone OS 26_0", "iPhone"], ["iPad; CPU OS 18_0", "iPad"], ["Linux; Android 15", "Android phone"], ["Windows NT 10.0; Win64; x64", "Windows PC"], ["Macintosh; Intel Mac OS X", "Mac"], ["X11; Linux x86_64", "Linux PC"], ["", "Phone"]]) {
      expect(open(value(signIns.redeem(signIns.linkKey!, { "user-agent": `Mozilla/5.0 (${agent})` })))?.phone?.name).toBe(name);
    }
  });

  it("goes by the right one when a page of this host set a cookie of the same name", () => {
    const { link, signIns } = world();
    const token = link();
    for (const cookies of [`orbit_remote=wkt_fake; orbit_remote=${token}`, `orbit_remote=${token}; orbit_remote=`]) {
      expect([cookies, signIns.open(cookies, true)?.key, remoteCookieAuthorized(cookies, token)]).toEqual([cookies, token, true]);
    }
    expect([signIns.open("orbit_remote=wkt_fake; orbit_remote=x", true), remoteCookieAuthorized("orbit_remote=wkt_fake; orbit_remote=x", token)]).toEqual([null, false]);
  });

  it("lets nobody in who opened a link before the phone that used it up", () => {
    const { signIns, phones, open } = world();
    const [first, stranger] = [1, 2].map(() => value(signIns.redeem(signIns.linkKey!, {})));
    expect(open(first!)?.phone).toBeTruthy();
    const next = signIns.linkKey;
    expect(open(stranger!)).toBeNull();
    expect(signIns.linkKey).toBe(next);
    expect(phones.list()).toHaveLength(1);
  });

  it("does not take a link preview that keeps its cookie for the phone", () => {
    const { signIns, phones, open } = world();
    const key = signIns.linkKey!;
    const preview = value(signIns.redeem(key, {}));
    expect(open(preview, false)).toBeNull();
    expect([signIns.linkKey, phones.list()]).toEqual([key, []]);
    expect(open(value(signIns.redeem(key, {})))?.phone).toBeTruthy();
  });

  it("starts with every phone still in when the phone link cannot be saved, and saves it at the next start", () => {
    const dir = sharedDir();
    const roomAgain = diskFull();
    const full = world(dir);
    expect(full.open(OLD_KEY)).toEqual({ key: OLD_KEY, phone: null });
    expect(full.signIns.linkKey).toMatch(/^[a-f0-9]{64}$/);
    // Its own sign-in would be lost with a restart, so it keeps the old one until the list can be saved.
    expect(full.move()).toBe("");
    roomAgain();
    const next = full.restart();
    expect(next.open(next.move())?.phone).toBeTruthy();
    expect(next.restart().signIns.linkKey).toBe(next.signIns.linkKey);
  });

  it("leaves the last version's key as it was, and takes phones linked there after going back", () => {
    const dir = sharedDir();
    const before = readFileSync(join(dir, "remote-key.json"), "utf8");
    const updated = world(dir);
    const own = updated.move();
    updated.link();
    expect(readFileSync(join(dir, "remote-key.json"), "utf8")).toBe(before);
    updated.clock.advance(20 * DAY_MS);
    const linkedThere = "c".repeat(64);
    writeFileSync(join(dir, "remote-key.json"), JSON.stringify({ key: linkedThere }));
    const forward = updated.restart();
    expect([forward.open(linkedThere)?.key, forward.open(own)?.phone?.name]).toEqual([linkedThere, "Phone"]);
    forward.clock.advance(30 * DAY_MS - 1);
    expect(forward.restart().open(linkedThere)).toBeTruthy();
    forward.clock.advance(1);
    expect(forward.restart().open(linkedThere)).toBeNull();
  });

  it("gives a phone that asks again before the first reply arrived the same sign-in, and lists it once", () => {
    const { signIns, phones, open } = world(sharedDir());
    const move = (address: string, agent = "iPhone") => value(signIns.pageCookie(open(OLD_KEY, false)!, { "x-forwarded-for": address, "user-agent": agent }));
    const own = move("100.64.0.1");
    expect(move("100.64.0.1")).toBe(own);
    expect(phones.list()).toHaveLength(1);
    const others = [move("100.64.0.2"), move("100.64.0.1", "iPad")];
    expect(new Set([own, ...others]).size).toBe(3);
    phones.revoke(open(own)!.phone!.id);
    expect(open(move("100.64.0.1"))?.phone).toBeTruthy();
    expect(open(own)).toBeNull();
  });

  it("signs no phone out for a wrong PC clock", () => {
    const release = Date.UTC(2026, 11, 24);
    const { clock, open, move } = world(sharedDir(), new FakeClock(release - 400 * DAY_MS));
    const early = move();
    clock.jump(400 * DAY_MS);
    expect(open(early)?.phone).toBeTruthy();
    const late = move();
    expect(open(late)?.phone).toBeTruthy();
    clock.jump(100 * DAY_MS);
    expect(open(late)?.phone).toBeTruthy();
    clock.jump(-100 * DAY_MS);
    expect([open(early)?.phone, open(late)?.phone]).toEqual([expect.anything(), expect.anything()]);
  });

  it("lets a new phone in while the list cannot be saved, and saves it once that works again", () => {
    const { clock, open, link, restart } = world();
    const roomAgain = diskFull();
    const token = link();
    expect(open(token)?.phone).toBeTruthy();
    clock.advance(5 * 60_000);
    expect(open(token)?.phone).toBeTruthy();
    expect(restart().open(token)).toBeNull();
    roomAgain();
    clock.advance(60_000);
    expect(restart().open(token)?.phone).toBeTruthy();
  });

  it("ends the shared key with a removed phone once a week has passed since the update", () => {
    const { clock, signIns, open, restart } = world(sharedDir());
    clock.advance(7 * DAY_MS - 1);
    signIns.phoneRemoved();
    expect(open(OLD_KEY)).toBeTruthy();
    clock.advance(1);
    signIns.phoneRemoved();
    expect(open(OLD_KEY)).toBeNull();
    expect(restart().open(OLD_KEY)).toBeNull();
  });

  it("still knows a Tailscale phone after the last version rewrote the list", () => {
    const { dir, phones, link, restart } = world();
    const token = link();
    phones.admit("Galaxy", "google", "sub");
    const path = join(dir, PHONES_FILE);
    // That version keeps ids and drops a `via` it does not know.
    const list = JSON.parse(readFileSync(path, "utf8"));
    for (const phone of list.phones) if (phone.via === "tailnet") delete phone.via;
    writeFileSync(path, JSON.stringify(list));
    const forward = restart();
    expect(forward.phones.list().map((phone) => [phone.name, phone.tailnet])).toEqual([["Phone", true], ["Galaxy", undefined]]);
    forward.phones.revoke(forward.open(token)!.phone!.id);
    expect(forward.open(token)).toBeNull();
  });

  it("swaps the shared key for an own sign-in on a page load, and knows it no more once no browser can still hold it", () => {
    const dir = sharedDir();
    const old = OLD_KEY;
    const before = world(dir);
    expect(readFileSync(join(dir, "remote-link.json"), "utf8")).not.toContain(old);
    expect(before.signIns.redeem(old, {})).toBeUndefined();
    const own = value(before.signIns.pageCookie(before.open(old)!, {}));
    expect(own).toMatch(/^wkt_/);
    before.clock.advance(30 * DAY_MS - 1);
    const late = before.restart();
    expect(late.open(old)).toEqual({ key: old, phone: null });
    expect(late.open(own)?.phone).toBeTruthy();
    late.clock.advance(1);
    expect(late.open(old)).toBeNull();
    expect(late.open(own)?.phone).toBeTruthy();
  });

  it("ends every sign-in, and the link a removed phone could have kept", () => {
    const { signIns, phones, open, link } = world();
    const token = link();
    const kept = signIns.linkKey!;
    const unused = value(signIns.redeem(kept, {}));
    phones.revoke(open(token)!.phone!.id);
    signIns.phoneRemoved();
    expect([open(token), open(unused), signIns.redeem(kept, {})]).toEqual([null, null, undefined]);
    const other = link();
    expect(phones.authenticate(other)).toBeNull();
    signIns.use({ keys: { key: "b".repeat(64), shared: null }, rotated: true });
    expect(open(other)).toBeNull();
    expect(phones.list()).toEqual([]);
    const relay = phones.admit("Pixel", "google", "sub");
    expect(relay.ok && open(relay.token)).toBeNull();
  });

  it("rejects unrelated hostnames when remote mode is on", () => {
    expect(resolveRemoteHost({ ORBIT_REMOTE_HOST: HOST })).toBe(HOST);
    expect(hostMatchesRemote(HOST, HOST)).toBe(true);
    expect(hostMatchesRemote(`${HOST}:443`, HOST)).toBe(true);
    expect(hostMatchesRemote(HOST.toUpperCase(), HOST)).toBe(true);
    expect(hostMatchesRemote("evil.example.com", HOST)).toBe(false);
    expect(hostMatchesRemote(`${HOST}.evil.com`, HOST)).toBe(false);
    expect(hostMatchesRemote(`evil-${HOST}`, HOST)).toBe(false);
    expect(hostMatchesRemote(undefined, HOST)).toBe(false);
    expect(originAllowedByRemote(`https://${HOST}`, HOST)).toBe(true);
    expect(originAllowedByRemote(`HTTPS://${HOST.toUpperCase()}`, HOST)).toBe(true);
    expect(originAllowedByRemote("https://evil.example.com", HOST)).toBe(false);
  });

  it("accepts only a bare https origin", () => {
    expect(originAllowedByRemote(`http://${HOST}`, HOST)).toBe(false);
    expect(originAllowedByRemote(`https://${HOST}:443`, HOST)).toBe(false);
    expect(originAllowedByRemote(`https://${HOST}:8443`, HOST)).toBe(false);
    expect(originAllowedByRemote(`https://${HOST}/`, HOST)).toBe(false);
    expect(originAllowedByRemote(`https://user@${HOST}`, HOST)).toBe(false);
  });

  it("keeps the link key across boots until a phone uses it", () => {
    const dir = freshDir();
    const first = loadOrCreateRemoteKeys(dir);
    expect(first).toEqual({ key: expect.stringMatching(/^[a-f0-9]{64}$/), shared: null });
    expect(loadOrCreateRemoteKeys(dir)).toEqual(first);
    expect(readFileSync(join(dir, "remote-link.json"), "utf8")).toContain(first.key);
    expect(loadOrCreateRemoteKeys(freshDir()).key).not.toBe(first.key);
  });

  it("never passes the key to the boot logger", () => {
    const dir = freshDir();
    const lines: string[] = [];
    const { host, keys } = initRemoteAccess({ ORBIT_REMOTE_HOST: HOST }, dir, (l) => lines.push(l));
    const key = keys?.key;
    expect(host).toBe(HOST);
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(lines).toEqual([
      `Remote mode on: https://${HOST}/remote?key=<redacted> (key in ${join(dir, "remote-link.json")})`,
    ]);
    expect(lines.some((l) => l.includes(key!))).toBe(false);
  });

  it("logs nothing and mints no key when off", () => {
    const lines: string[] = [];
    expect(initRemoteAccess({}, freshDir(), (l) => lines.push(l))).toEqual({ host: undefined, keys: null, rotated: false });
    expect(lines).toEqual([]);
  });

  it("builds the phone link only when both host and key are set", () => {
    expect(remoteLinkUrl(HOST, "a".repeat(64))).toBe(`https://${HOST}/remote?key=${"a".repeat(64)}`);
    expect(remoteLinkUrl(undefined, "a".repeat(64))).toBeUndefined();
    expect(remoteLinkUrl(HOST, undefined)).toBeUndefined();
    expect(remoteLinkUrl(undefined, undefined)).toBeUndefined();
  });

  it("regenerates the key when ORBIT_REMOTE_ROTATE_KEY is truthy", () => {
    const dir = freshDir();
    const quiet = () => {};
    const first = initRemoteAccess({ ORBIT_REMOTE_HOST: HOST }, dir, quiet).keys?.key;
    expect(initRemoteAccess({ ORBIT_REMOTE_HOST: HOST, ORBIT_REMOTE_ROTATE_KEY: "0" }, dir, quiet)).toMatchObject({ keys: { key: first }, rotated: false });
    const again = initRemoteAccess({ ORBIT_REMOTE_HOST: HOST, ORBIT_REMOTE_ROTATE_KEY: "1" }, dir, quiet);
    const rotated = again.keys?.key;
    expect(again).toMatchObject({ keys: { shared: null }, rotated: true });
    expect(rotated).toMatch(/^[a-f0-9]{64}$/);
    expect(rotated).not.toBe(first);
    expect(remoteCookieAuthorized(`orbit_remote=${first}`, rotated)).toBe(false);
    expect(loadOrCreateRemoteKeys(dir).key).toBe(rotated);
  });

  describe("tailscale auto-detect", () => {
    const PORT = 8799;
    const SERVE = `serve --bg --https=443 http://127.0.0.1:${PORT}`;
    const running = JSON.stringify({ BackendState: "Running", Self: { DNSName: `${HOST.toUpperCase()}.` } });
    const servedTo = (proxy: string) =>
      JSON.stringify({ TCP: { "443": { HTTPS: true } }, Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: proxy } } } } });
    const detect = (env: NodeJS.ProcessEnv, outputs: Record<string, string | Error>, platform: NodeJS.Platform = "linux") => {
      const lines: string[] = [];
      const calls: string[] = [];
      const exec = async (file: string, args: string[]) => {
        calls.push([file, ...args].join(" "));
        const out = outputs[args.join(" ")] ?? Object.assign(new Error("찾을 수 없음"), { code: "ENOENT" });
        if (out instanceof Error) throw out;
        return out;
      };
      return { lines, calls, host: autoRemoteHost(env, PORT, exec, (l) => lines.push(l), platform) };
    };

    it("serves 443 to this port when Tailscale is running and 443 is free", async () => {
      const run = detect({}, { "status --json": running, "serve status --json": "{}", [SERVE]: "" });
      expect(await run.host).toBe(HOST);
      expect(run.calls).toEqual(["tailscale status --json", "tailscale serve status --json", `tailscale ${SERVE}`]);
      expect(run.lines).toEqual([]);
    });

    it("leaves an existing serve rule to this port alone", async () => {
      const run = detect({}, { "status --json": running, "serve status --json": servedTo(`http://127.0.0.1:${PORT}`) });
      expect(await run.host).toBe(HOST);
      expect(run.calls).not.toContain(`tailscale ${SERVE}`);
    });

    it("never overwrites 443 serving something else", async () => {
      for (const serve of [servedTo("http://127.0.0.1:3000"), JSON.stringify({ TCP: { "443": { TCPForward: "127.0.0.1:22" } } })]) {
        const run = detect({}, { "status --json": running, "serve status --json": serve, [SERVE]: "" });
        expect(await run.host).toBeUndefined();
        expect(run.calls).not.toContain(`tailscale ${SERVE}`);
        expect(run.lines).toEqual([`Remote auto: ${HOST}:443 already serves something else, remote off`]);
      }
    });

    it("logs the reason when serve fails", async () => {
      const run = detect({}, { "status --json": running, "serve status --json": "{}", [SERVE]: new Error("HTTPS is not enabled") });
      expect(await run.host).toBeUndefined();
      expect(run.lines).toEqual(["Remote auto: tailscale serve failed, remote off: HTTPS is not enabled"]);
    });

    it("stays off when logged out", async () => {
      const run = detect({}, { "status --json": JSON.stringify({ BackendState: "NeedsLogin", Self: { DNSName: "" } }) });
      expect(await run.host).toBeUndefined();
      expect(run.calls).toEqual(["tailscale status --json"]);
      expect(run.lines).toEqual(["Remote auto: Tailscale not logged in (NeedsLogin), remote off"]);
    });

    it("stays off when Tailscale is not installed", async () => {
      const run = detect({}, {}, "win32");
      expect(await run.host).toBeUndefined();
      expect(run.calls).toEqual(["tailscale status --json", "C:\\Program Files\\Tailscale\\tailscale.exe status --json"]);
      expect(run.lines).toEqual(["Remote auto: Tailscale not found, remote off"]);
    });

    it("finds the Mac app's own CLI when tailscale is not on PATH", async () => {
      const app = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
      const outputs: Record<string, string> = { "status --json": running, "serve status --json": "{}", [SERVE]: "" };
      const calls: string[] = [];
      const setups: RemoteSetup[] = [];
      const exec = async (file: string, args: string[]) => {
        calls.push([file, ...args].join(" "));
        if (file !== app) throw Object.assign(new Error("spawn tailscale ENOENT"), { code: "ENOENT" });
        return outputs[args.join(" ")] ?? "";
      };
      expect(await autoRemoteHost({}, PORT, exec, () => {}, "darwin", (setup) => setups.push(setup))).toBe(HOST);
      expect(calls.slice(0, 3)).toEqual(["tailscale status --json", `${app} status --json`, `${app} serve status --json`]);
      expect(setups.map((setup) => setup.state)).not.toContain("missing");
    });

    it("skips detection when ORBIT_REMOTE_AUTO=0", async () => {
      const run = detect({ ORBIT_REMOTE_AUTO: "0" }, { "status --json": running, "serve status --json": "{}", [SERVE]: "" });
      expect(await run.host).toBeUndefined();
      expect(run.calls).toEqual([]);
      expect(run.lines).toEqual([]);
    });

    it("only reads status when ORBIT_REMOTE_HOST is set", async () => {
      const run = detect({ ORBIT_REMOTE_HOST: "other.tail1234.ts.net" }, { "status --json": running, "serve status --json": "{}", [SERVE]: "" });
      expect(await run.host).toBeUndefined();
      expect(run.calls).toEqual(["tailscale status --json"]);
      expect(run.lines).toEqual([]);
    });

    it("mints a key for the detected host", () => {
      const { host, keys } = initRemoteAccess({}, freshDir(), () => {}, HOST);
      const key = keys?.key;
      expect(host).toBe(HOST);
      expect(key).toMatch(/^[a-f0-9]{64}$/);
    });
  });
});

describe("Phone Link setup", () => {
  const enableUrl = "https://login.tailscale.com/f/serve?node=node123&next=%2F";
  const running = JSON.stringify({ BackendState: "Running", Self: { DNSName: `${HOST}.` } });
  const quiet = () => {};

  function fake(failure?: Error) {
    return async (_file: string, args: string[]) => {
      if (args[0] === "status") return running;
      if (args[1] === "status") return "{}";
      if (failure) throw failure;
      return "";
    };
  }

  it("reports the exact Serve enable URL from output beyond the log limit", async () => {
    let setup: RemoteSetup | undefined;
    const error = Object.assign(new Error("command failed"), {
      stderr: "progress ".repeat(100),
      stdout: `Serve is not enabled on your tailnet.\nTo enable, visit:\n${enableUrl}\n`,
    });
    expect(await autoRemoteHost({}, 8799, fake(error), quiet, "linux", (value) => { setup = value; })).toBeUndefined();
    expect(setup).toMatchObject({ state: "serve-disabled", enableUrl });
  });

  it.each([
    "http://login.tailscale.com/f/serve?node=x",
    "https://login.tailscale.com.evil.test/f/serve?node=x",
    "https://login.tailscale.com@evil.test/f/serve?node=x",
    "https://evil.test/f/serve?node=x",
    "https://login.tailscale.com:444/f/serve?node=x",
    "https://user@login.tailscale.com/f/serve?node=x",
  ])("refuses an untrusted setup URL %s", async (url) => {
    let setup: RemoteSetup | undefined;
    await autoRemoteHost({}, 8799, fake(new Error(`Serve is not enabled on your tailnet. ${url}`)), quiet, "linux", (value) => { setup = value; });
    expect(setup).toMatchObject({ state: "serve-disabled" });
  });

  it("does not offer an enable URL for an unrelated Serve failure", async () => {
    let setup: RemoteSetup | undefined;
    await autoRemoteHost({}, 8799, fake(new Error(`connection failed ${enableUrl}`)), quiet, "linux", (value) => { setup = value; });
    expect(setup).toMatchObject({ state: "error" });
  });

  it.each([
    [Object.assign(new Error("찾을 수 없음"), { code: "ENOENT" }), "missing"],
    [new Error("Cannot read ENOENT.txt"), "not-running"],
    [new Error("failed to connect to local tailscaled"), "not-running"],
  ])("reports unavailable Tailscale: %s", async (error, state) => {
    let setup: RemoteSetup | undefined;
    await autoRemoteHost({}, 8799, async () => { throw error; }, quiet, "win32", (value) => { setup = value; });
    expect(setup).toEqual({ state });
  });

  it.each(["Stopped", "NeedsLogin"])("reports Tailscale %s with a start/connect step", async (BackendState) => {
    let setup: RemoteSetup | undefined;
    await autoRemoteHost({}, 8799, async () => JSON.stringify({ BackendState }), quiet, "linux", (value) => { setup = value; });
    expect(setup).toMatchObject({ state: "not-running" });
  });

  it.each(["missing", "not-running", "serve-disabled"])("recovers from %s without restarting or overlapping detection", async (initial) => {
    let available = false;
    let now = 0;
    const hosts: string[] = [];
    let calls = 0;
    const exec = async (file: string, args: string[]) => {
      calls++;
      if (!available && initial === "missing") throw Object.assign(new Error("찾을 수 없음"), { code: "ENOENT" });
      if (!available && initial === "not-running") return JSON.stringify({ BackendState: "Stopped" });
      return fake(!available ? new Error(`Serve is not enabled on your tailnet. ${enableUrl}`) : undefined)(file, args);
    };
    const retry = remoteHostRetry({}, 8799, (host) => hosts.push(host), exec, quiet, "linux", () => now);
    await Promise.all([retry.refresh(), retry.refresh()]);
    expect(retry.status().state).toBe(initial);
    const firstCalls = calls;
    available = true;
    await retry.refresh();
    expect(calls).toBe(firstCalls);
    now = 5_000;
    await Promise.all([retry.refresh(), retry.refresh()]);
    expect(retry.status()).toMatchObject({ state: "ready" });
    expect(hosts).toEqual([HOST]);
    expect(calls - firstCalls).toBe(3);
    now = 10_000;
    await retry.refresh();
    expect(hosts).toEqual([HOST]);
  });

  it("keeps explicit auto-off from starting Tailscale", async () => {
    const retry = remoteHostRetry({ ORBIT_REMOTE_AUTO: "0" }, 8799, () => { throw new Error("unexpected host"); }, async () => { throw new Error("unexpected command"); }, quiet);
    await retry.refresh();
    expect(retry.status()).toMatchObject({ state: "disabled" });
  });

  it("does not add background CLI runs to slow Devices probes", async () => {
    vi.useFakeTimers();
    try {
      const exec = vi.fn(async () => JSON.stringify({ BackendState: "NeedsLogin" }));
      const retry = remoteHostRetry({}, 8799, () => {}, exec, quiet, "linux");
      await retry.refresh(true);
      for (let i = 0; i < 9; i++) {
        await vi.advanceTimersByTimeAsync(6_100);
        await retry.refresh(true);
      }
      await vi.advanceTimersByTimeAsync(5_100);
      expect(exec).toHaveBeenCalledTimes(10);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("picks up a Tailscale that starts after Wink without a request", async () => {
    vi.useFakeTimers();
    try {
      let up = false;
      const hosts: string[] = [];
      const calls: string[] = [];
      const lines: string[] = [];
      const exec = async (file: string, args: string[]) => {
        calls.push(args.join(" "));
        if (!up) throw new Error("failed to connect to local tailscaled");
        return fake()(file, args);
      };
      const retry = remoteHostRetry({}, 8799, (host) => hosts.push(host), exec, (line) => lines.push(line), "linux");
      await retry.refresh();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(calls).toEqual(["status --json", "status --json"]);
      expect(lines).toEqual(["Remote auto: Tailscale not found, remote off"]);
      up = true;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(hosts).toEqual([HOST]);
      expect(retry.status()).toMatchObject({ state: "ready" });
      calls.length = 0;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(calls).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["error", "not-running"])("keeps polling after an error from %s and publishes the recovered host", async (initial) => {
    vi.useFakeTimers();
    try {
      let state = initial;
      const hosts: string[] = [];
      const exec = vi.fn(async (file: string, args: string[]) => {
        if (state === "not-running") return JSON.stringify({ BackendState: "Stopped" });
        return fake(state === "error" ? new Error("tailscaled restarting") : undefined)(file, args);
      });
      const retry = remoteHostRetry({}, 8799, (host) => hosts.push(host), exec, quiet, "linux");
      await retry.refresh();
      expect(retry.status()).toMatchObject({ state: initial });
      expect(vi.getTimerCount()).toBe(1);
      state = "error";
      await vi.advanceTimersByTimeAsync(30_000);
      expect(retry.status()).toMatchObject({ state: "error" });
      expect(hosts).toEqual([]);
      expect(vi.getTimerCount()).toBe(1);
      state = "ready";
      await vi.advanceTimersByTimeAsync(30_000);
      expect(hosts).toEqual([HOST]);
      expect(retry.status()).toMatchObject({ state: "ready" });
      expect(vi.getTimerCount()).toBe(0);
      exec.mockClear();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(exec).not.toHaveBeenCalled();
      expect(hosts).toEqual([HOST]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["disabled", "serve-disabled"])("stops re-detecting when %s", async (state) => {
    vi.useFakeTimers();
    try {
      const env: NodeJS.ProcessEnv = {};
      let up = false;
      let calls = 0;
      const exec = async (file: string, args: string[]) => {
        calls++;
        if (!up) return JSON.stringify({ BackendState: "Stopped" });
        return fake(new Error("Serve is not enabled on your tailnet"))(file, args);
      };
      const retry = remoteHostRetry(env, 8799, () => {}, exec, quiet, "linux");
      await retry.refresh();
      expect(vi.getTimerCount()).toBe(1);
      up = true;
      if (state === "disabled") env.ORBIT_REMOTE_AUTO = "0";
      await vi.advanceTimersByTimeAsync(30_000);
      expect(retry.status()).toMatchObject({ state });
      expect(vi.getTimerCount()).toBe(0);
      const first = calls;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(calls).toBe(first);
    } finally {
      vi.useRealTimers();
    }
  });
});
