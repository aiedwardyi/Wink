import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";

import { describe, expect, it, vi } from "vitest";

import { signInPage } from "./google-signin-page.mjs";
import { handOffPage } from "./tab-page.cjs";
import { translate } from "./i18n.mjs";
import { createGoogleAccountController, createGoogleSessionPush, googleClient, googleServerEnv, pkcePair, runGoogleSignIn, watchDevServer } from "./google-signin.mjs";

const CLIENT = { id: "client-id-test", secret: "client-secret-test" };
const DRIVE_FILE = "https://www.googleapis.com/auth/drive.file";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

function idToken(claims) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "none" })}.${part(claims)}.sig`;
}

function tokenEndpoint({ status = 200, scope = `openid email ${DRIVE_FILE}`, error, iss = "https://accounts.google.com" } = {}) {
  const calls = [];
  const fetch = vi.fn(async (url, init) => {
    calls.push({ url: String(url), form: Object.fromEntries(new URLSearchParams(String(init.body))) });
    const body = error
      ? { error }
      : { access_token: "access-SECRET", refresh_token: "refresh-SECRET", scope, id_token: idToken({ iss, aud: CLIENT.id, sub: "sub-1", email: "me@example.com" }) };
    return new Response(JSON.stringify(body), { status: error ? 400 : status });
  });
  return { fetch, calls };
}

function hit(url) {
  return new Promise((resolve, reject) => {
    request(url, { agent: false }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode, text }));
    })
      .on("error", reject)
      .end();
  });
}

/** A browser that follows Google's redirect back with `edit` applied to the callback query. */
function browser(edit = (query) => query.set("code", "auth-code")) {
  const seen = { pages: [] };
  const openExternal = vi.fn(async (authUrl) => {
    const auth = new URL(authUrl);
    seen.auth = auth;
    const callback = new URL(auth.searchParams.get("redirect_uri"));
    callback.searchParams.set("state", auth.searchParams.get("state"));
    edit(callback.searchParams);
    seen.pages.push(await hit(`${callback.origin}/favicon.ico`));
    seen.pages.push(await hit(callback.toString()));
  });
  return { openExternal, seen };
}

/** A token POST that stays pending until released; `honorSignal` makes it reject on abort like real fetch. */
function pendingExchange({ honorSignal }) {
  let release;
  let started;
  const begun = new Promise((resolve) => (started = resolve));
  const reply = new Promise((resolve) => (release = () => resolve(tokenEndpoint().fetch(TOKEN_URL, { body: "" }))));
  const fetch = vi.fn((_url, init) => {
    started();
    if (!honorSignal) return reply;
    return new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
      reply.then(resolve);
    });
  });
  return { fetch, begun, release };
}

function rawGet(port, target) {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write([`GET ${target} HTTP/1.1`, "Host: 127.0.0.1", "Connection: close", "", ""].join("\r\n")));
    let text = "";
    socket.on("data", (chunk) => (text += chunk));
    socket.on("end", () => resolve(text));
    socket.on("error", reject);
  });
}

async function closed(address) {
  await expect(hit(`http://127.0.0.1:${address.port}/`)).rejects.toMatchObject({ code: "ECONNREFUSED" });
}

describe("google sign-in", () => {
  it("makes an S256 PKCE pair", () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
    expect(pkcePair().verifier).not.toBe(verifier);
  });

  it("signs in through a 127.0.0.1 listener, then closes it", async () => {
    const endpoint = tokenEndpoint();
    const { openExternal, seen } = browser();
    let address;
    const session = await runGoogleSignIn({ client: CLIENT, openExternal, fetch: endpoint.fetch, onListening: (value) => (address = value) });

    expect(session).toEqual({ refreshToken: "refresh-SECRET", sub: "sub-1", email: "me@example.com", idToken: expect.stringMatching(/^ey/) });
    expect(address.address).toBe("127.0.0.1");
    expect(Object.fromEntries(seen.auth.searchParams)).toMatchObject({
      client_id: CLIENT.id,
      redirect_uri: `http://127.0.0.1:${address.port}`,
      response_type: "code",
      scope: `openid email ${DRIVE_FILE} profile`,
      code_challenge_method: "S256",
      access_type: "offline",
      prompt: "consent select_account",
    });
    expect(seen.auth.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{22}$/);
    await openExternal.mock.results[0].value;
    expect(seen.pages[0].status).toBe(404);
    expect(seen.pages[1]).toMatchObject({ status: 200 });
    expect(seen.pages[1].text).toContain("You can close this tab and go back to Wink.");
    expect(seen.pages[1].text).toContain('<svg width="64" height="64" viewBox="0 0 256 256" role="img" aria-label="Wink"');
    expect(seen.pages[1].text).not.toMatch(/auth-code|refresh-SECRET|me@example.com|https?:\/\/(?!www\.w3\.org)/);

    const form = endpoint.calls[0].form;
    expect(form).toMatchObject({ code: "auth-code", grant_type: "authorization_code", client_id: CLIENT.id, client_secret: CLIENT.secret, redirect_uri: `http://127.0.0.1:${address.port}` });
    expect(createHash("sha256").update(form.code_verifier).digest("base64url")).toBe(seen.auth.searchParams.get("code_challenge"));
    await closed(address);
  });

  it("renders the not-completed page in the UI language", async () => {
    const { openExternal, seen } = browser((query) => query.set("error", "access_denied"));
    await expect(runGoogleSignIn({ client: CLIENT, openExternal, fetch: tokenEndpoint().fetch, getLocale: () => "ko" })).rejects.toMatchObject({ code: "access-denied" });
    await openExternal.mock.results[0].value;
    expect(seen.pages[1].text).toContain('<html lang="ko">');
    expect(seen.pages[1].text).toContain("로그인을 마치지 못했어요");
    expect(seen.pages[1].text).toContain("background:#070707");
    expect(seen.pages[1].text).not.toContain("#16a34a");
  });

  it("escapes page text", () => {
    const page = signInPage({ title: "<b>&", body: '"x"', next: { url: "https://app.getwink.dev/?a=1&b=2", label: "<open>" } });
    expect(page).toContain('<h1 style="margin:0 0 10px;font-size:18px;display:flex;align-items:center;justify-content:center;gap:8px">&#60;b&#62;&#38;</h1>');
    expect(page).toContain('<p style="margin:0;color:#a1a1aa;line-height:1.5;word-break:keep-all">&#34;x&#34;</p>');
    expect(page).toContain('<a href="https://app.getwink.dev/?a=1&#38;b=2">&#60;open&#62;</a>');
    expect(page).not.toContain("<b>");
    expect(page).not.toContain('"x"');
    expect(page).not.toContain("<open>");
  });

  it("matches the open-PC tab for the same heading and help line", () => {
    for (const locale of ["en", "ko"]) {
      const heading = translate(locale, "google.signedIn");
      const help = translate(locale, "google.signedInHint");
      expect(signInPage({ locale, title: heading, body: help })).toBe(handOffPage({ lang: locale, heading, help }));
    }
  });

  it("paints the signed-in tab like the open-PC tab, and a failed sign-in has no check", () => {
    const signedIn = signInPage({ locale: "en", title: translate("en", "google.signedIn"), body: translate("en", "google.signedInHint") });
    expect(signedIn).toContain("background:#070707");
    expect(signedIn).toContain("color:#f5f5f5");
    expect(signedIn).toContain('name="color-scheme" content="dark"');
    expect(signedIn).toContain("font:14px system-ui,sans-serif");
    expect(signedIn).toContain("font-size:18px");
    expect(signedIn).toContain("color:#a1a1aa");
    expect(signedIn).toContain('width="64" height="64"');
    expect(signedIn).toContain('aria-label="Wink"');
    expect(signedIn).toContain('fill="#16a34a"');
    const failed = signInPage({ locale: "en", title: translate("en", "google.failed"), body: translate("en", "google.failedHint") });
    expect(failed).not.toContain("#16a34a");
    expect(failed).not.toContain('aria-hidden="true"');
    expect(failed).toContain("Sign-in didn&#39;t finish");
    for (const page of [signedIn, failed]) {
      expect(page.match(/<main\b/g)).toHaveLength(1);
      expect(page.match(/<h1\b/g)).toHaveLength(1);
      expect(page).toMatch(/<main[^>]*>.*<h1[^>]*>.*<\/h1>.*<\/main>/);
    }
    const missed = signInPage({ locale: "en", title: translate("en", "google.notCompleted"), body: translate("en", "google.notCompletedHint") });
    expect(missed).not.toContain("#16a34a");
    const opening = signInPage({
      locale: "en",
      title: translate("en", "google.signedIn"),
      body: translate("en", "google.openingDashboard"),
      next: { url: "https://app.getwink.dev/", label: translate("en", "google.openDashboard") },
    });
    expect(opening).toContain('<meta http-equiv="refresh" content="1;url=https://app.getwink.dev/">');
    expect(opening).toContain(`${translate("en", "google.openingDashboard")}</p><a href="https://app.getwink.dev/">${translate("en", "google.openDashboard")}</a>`);
    expect(opening).toContain("a{color:#a1a1aa;text-decoration:underline}");
    expect(opening).toContain('fill="#16a34a"');
    expect(opening).not.toContain("<script");
  });

  it("rejects a state mismatch and closes", async () => {
    const endpoint = tokenEndpoint();
    const activateWindow = vi.fn();
    const { openExternal, seen } = browser((query) => {
      query.set("state", "forged");
      query.set("code", "auth-code");
    });
    let address;
    await expect(runGoogleSignIn({ client: CLIENT, openExternal, activateWindow, fetch: endpoint.fetch, onListening: (value) => (address = value) })).rejects.toMatchObject({ code: "state-mismatch" });
    expect(activateWindow).not.toHaveBeenCalled();
    await openExternal.mock.results[0].value;
    expect(seen.pages[1].status).toBe(400);
    expect(endpoint.fetch).not.toHaveBeenCalled();
    await closed(address);
  });

  it("closes on a Google error", async () => {
    const endpoint = tokenEndpoint();
    const { openExternal } = browser((query) => query.set("error", "access_denied"));
    let address;
    await expect(runGoogleSignIn({ client: CLIENT, openExternal, fetch: endpoint.fetch, onListening: (value) => (address = value) })).rejects.toMatchObject({ code: "access-denied" });
    expect(endpoint.fetch).not.toHaveBeenCalled();
    await closed(address);
  });

  it.each([
    ["admin_policy_enforced", "blocked"],
    ["constructor", "google-error"],
    ["server_error", "google-error"],
  ])("maps the callback error %s to %s", async (error, code) => {
    const endpoint = tokenEndpoint();
    const { openExternal } = browser((query) => query.set("error", error));
    await expect(runGoogleSignIn({ client: CLIENT, openExternal, fetch: endpoint.fetch })).rejects.toMatchObject({ code });
    expect(endpoint.fetch).not.toHaveBeenCalled();
  });

  it("answers a raw // request with 400 and keeps waiting for the callback", async () => {
    const endpoint = tokenEndpoint();
    const real = browser();
    let raw;
    const openExternal = async (authUrl) => {
      raw = await rawGet(Number(new URL(new URL(authUrl).searchParams.get("redirect_uri")).port), "//");
      await real.openExternal(authUrl);
    };
    const session = await runGoogleSignIn({ client: CLIENT, openExternal, fetch: endpoint.fetch });
    expect(raw).toMatch(/^HTTP\/1\.1 400 /);
    expect(session.email).toBe("me@example.com");
  });

  it("closes on cancel", async () => {
    const controller = new AbortController();
    let address;
    const run = runGoogleSignIn({ client: CLIENT, openExternal: async () => controller.abort(), fetch: vi.fn(), signal: controller.signal, onListening: (value) => (address = value) });
    await expect(run).rejects.toMatchObject({ code: "cancelled" });
    await closed(address);
  });

  it("a cancel before listen never opens the browser", async () => {
    const controller = new AbortController();
    controller.abort();
    const openExternal = vi.fn(async () => {});
    let address;
    const run = runGoogleSignIn({
      client: CLIENT,
      openExternal,
      fetch: vi.fn(),
      signal: controller.signal,
      onListening: (value) => (address = value),
    });
    await expect(run).rejects.toMatchObject({ code: "cancelled" });
    expect(openExternal).not.toHaveBeenCalled();
    await closed(address);
  });

  it("closes on timeout", async () => {
    let address;
    const run = runGoogleSignIn({ client: CLIENT, openExternal: async () => {}, fetch: vi.fn(), timeoutMs: 50, onListening: (value) => (address = value) });
    await expect(run).rejects.toMatchObject({ code: "timeout" });
    await closed(address);
  });

  it("stores nothing when drive.file was unticked", async () => {
    const endpoint = tokenEndpoint({ scope: "openid email" });
    const saveSession = vi.fn();
    const google = createGoogleAccountController({ client: CLIENT, openExternal: browser().openExternal, fetch: endpoint.fetch, saveSession, clearSession: vi.fn() });
    expect(await google.signIn()).toEqual({ ok: false, error: "drive-permission-missing" });
    expect(saveSession).not.toHaveBeenCalled();
  });

  it("maps admin_policy_enforced on the exchange to blocked", async () => {
    const endpoint = tokenEndpoint({ error: "admin_policy_enforced" });
    const saveSession = vi.fn();
    const google = createGoogleAccountController({ client: CLIENT, openExternal: browser().openExternal, fetch: endpoint.fetch, saveSession, clearSession: vi.fn() });
    expect(await google.signIn()).toEqual({ ok: false, error: "blocked" });
    expect(saveSession).not.toHaveBeenCalled();
  });

  it.each(["cancel", "signOut"])("%s during the token exchange saves nothing", async (action) => {
    for (const honorSignal of [true, false]) {
      const exchange = pendingExchange({ honorSignal });
      const saveSession = vi.fn();
      const google = createGoogleAccountController({ client: CLIENT, openExternal: browser().openExternal, fetch: exchange.fetch, saveSession, clearSession: vi.fn() });
      const run = google.signIn();
      await exchange.begun;
      await google[action]();
      exchange.release();
      expect(await run).toEqual({ ok: false, error: "cancelled" });
      expect(saveSession).not.toHaveBeenCalled();
    }
  });

  it("a newer sign-in wins over a pending exchange", async () => {
    const first = pendingExchange({ honorSignal: false });
    const second = tokenEndpoint();
    const fetch = vi.fn().mockImplementationOnce(first.fetch).mockImplementationOnce(second.fetch);
    const saveSession = vi.fn();
    const google = createGoogleAccountController({ client: CLIENT, openExternal: browser().openExternal, fetch, saveSession, clearSession: vi.fn() });
    const older = google.signIn();
    await first.begun;
    const newer = google.signIn();
    expect(await newer).toEqual({ ok: true, email: "me@example.com" });
    first.release();
    expect(await older).toEqual({ ok: false, error: "cancelled" });
    expect(saveSession).toHaveBeenCalledOnce();
  });

  it.each([null, "https://evil.example.com", "accounts.google.com.evil.example"])("rejects an id token issued by %s", async (iss) => {
    const endpoint = tokenEndpoint({ iss });
    const saveSession = vi.fn();
    const google = createGoogleAccountController({ client: CLIENT, openExternal: browser().openExternal, fetch: endpoint.fetch, saveSession, clearSession: vi.fn() });
    expect(await google.signIn()).toEqual({ ok: false, error: "exchange-failed" });
    expect(saveSession).not.toHaveBeenCalled();
  });

  it.each(["https://accounts.google.com", "accounts.google.com"])("accepts the issuer %s", async (iss) => {
    const google = createGoogleAccountController({ client: CLIENT, openExternal: browser().openExternal, fetch: tokenEndpoint({ iss }).fetch, saveSession: vi.fn(), clearSession: vi.fn() });
    expect(await google.signIn()).toEqual({ ok: true, email: "me@example.com" });
  });

  it("saves the session and returns only the email", async () => {
    const endpoint = tokenEndpoint();
    const saveSession = vi.fn();
    const google = createGoogleAccountController({ client: CLIENT, openExternal: browser().openExternal, fetch: endpoint.fetch, saveSession, clearSession: vi.fn() });
    expect(await google.signIn()).toEqual({ ok: true, email: "me@example.com" });
    // The ID token goes beside the stored session, never inside it.
    expect(saveSession).toHaveBeenCalledExactlyOnceWith({ refreshToken: "refresh-SECRET", sub: "sub-1", email: "me@example.com" }, expect.stringMatching(/^ey/));
  });

  it.each([false, true])("activates Wink once after saving the session (hold=%s)", async (hold) => {
    const calls = [];
    const google = createGoogleAccountController({
      client: CLIENT,
      openExternal: browser().openExternal,
      fetch: tokenEndpoint().fetch,
      saveSession: async () => {
        await Promise.resolve();
        calls.push("saved");
      },
      activateWindow: () => calls.push("activated"),
    });
    expect(await google.signIn({ hold })).toMatchObject({ ok: true });
    expect(calls).toEqual(["saved", "activated"]);
    google.finish();
  });

  it("leaves Wink alone when cancelled during the save", async () => {
    const activateWindow = vi.fn();
    const google = createGoogleAccountController({
      client: CLIENT,
      openExternal: browser().openExternal,
      fetch: tokenEndpoint().fetch,
      saveSession: async () => google.cancel(),
      activateWindow,
    });
    expect(await google.signIn()).toEqual({ ok: false, error: "cancelled" });
    expect(activateWindow).not.toHaveBeenCalled();
  });

  it("holds the tab until finish, then opens the dashboard only when told", async () => {
    const ok = browser();
    const session = await runGoogleSignIn({ client: CLIENT, openExternal: ok.openExternal, fetch: tokenEndpoint().fetch, hold: true });
    expect(ok.seen.pages).toHaveLength(1);
    session.finish("https://app.getwink.dev/");
    await ok.openExternal.mock.results[0].value;
    expect(ok.seen.pages[1].text).toContain('<meta http-equiv="refresh" content="1;url=https://app.getwink.dev/">');
    expect(ok.seen.pages[1].text).toContain('<a href="https://app.getwink.dev/">Open dashboard</a>');
    expect(ok.seen.pages[1].text).toContain("Opening your Wink dashboard...");

    const stays = browser();
    (await runGoogleSignIn({ client: CLIENT, openExternal: stays.openExternal, fetch: tokenEndpoint().fetch, hold: true })).finish();
    await stays.openExternal.mock.results[0].value;
    expect(stays.seen.pages[1].text).toContain("signed in");
    expect(stays.seen.pages[1].text).not.toMatch(/refresh|app\.getwink\.dev/);

    const plain = browser();
    await runGoogleSignIn({ client: CLIENT, openExternal: plain.openExternal, fetch: tokenEndpoint().fetch });
    await plain.openExternal.mock.results[0].value;
    expect(plain.seen.pages[1].text).not.toContain("refresh");

    const denied = browser((query) => query.set("error", "access_denied"));
    await expect(runGoogleSignIn({ client: CLIENT, openExternal: denied.openExternal, fetch: tokenEndpoint().fetch, hold: true })).rejects.toMatchObject({ code: "access-denied" });
    await denied.openExternal.mock.results[0].value;
    expect(denied.seen.pages[1].text).not.toMatch(/refresh|app\.getwink\.dev/);

    const forged = browser((query) => {
      query.set("state", "forged");
      query.set("code", "auth-code");
    });
    await expect(runGoogleSignIn({ client: CLIENT, openExternal: forged.openExternal, fetch: tokenEndpoint().fetch, hold: true })).rejects.toMatchObject({ code: "state-mismatch" });
    await forged.openExternal.mock.results[0].value;
    expect(forged.seen.pages[1].text).not.toMatch(/refresh|app\.getwink\.dev/);
  });

  it("a held tab nobody sends on still gets the signed-in page by the sign-in deadline", async () => {
    const waits = browser();
    await runGoogleSignIn({ client: CLIENT, openExternal: waits.openExternal, fetch: tokenEndpoint().fetch, hold: true, timeoutMs: 1_000 });
    await waits.openExternal.mock.results[0].value;
    expect(waits.seen.pages[1].text).toContain("signed in");
    expect(waits.seen.pages[1].text).not.toContain("refresh");
  });

  it("shows success only after the exchange and the save worked", async () => {
    const exchangeFails = browser();
    await expect(runGoogleSignIn({ client: CLIENT, openExternal: exchangeFails.openExternal, fetch: tokenEndpoint({ error: "invalid_grant" }).fetch, hold: true })).rejects.toMatchObject({ code: "exchange-failed" });
    await exchangeFails.openExternal.mock.results[0].value;
    expect(exchangeFails.seen.pages[1].text).toContain("Sign-in didn&#39;t finish");
    expect(exchangeFails.seen.pages[1].text).not.toMatch(/signed in|refresh|app\.getwink\.dev/);

    const saveFails = browser();
    const activateWindow = vi.fn();
    const google = createGoogleAccountController({
      client: CLIENT,
      openExternal: saveFails.openExternal,
      fetch: tokenEndpoint().fetch,
      saveSession: vi.fn().mockRejectedValue(new Error("store down")),
      activateWindow,
      clearSession: vi.fn(),
    });
    expect(await google.signIn({ hold: true })).toEqual({ ok: false, error: "store-failed" });
    expect(activateWindow).not.toHaveBeenCalled();
    await saveFails.openExternal.mock.results[0].value;
    expect(saveFails.seen.pages[1].text).toContain("Sign-in didn&#39;t finish");
    expect(saveFails.seen.pages[1].text).not.toMatch(/signed in|refresh|app\.getwink\.dev/);
  });

  it("a held sign-in opens only the dashboard, and only on finish", async () => {
    const run = async (release, saved = "wink.test") => {
      const { openExternal, seen } = browser();
      const google = createGoogleAccountController({ client: CLIENT, openExternal, fetch: tokenEndpoint().fetch, saveSession: vi.fn(), clearSession: vi.fn(), relayBase: () => saved });
      expect(await google.signIn({ hold: true })).toEqual({ ok: true, email: "me@example.com" });
      expect(seen.pages).toHaveLength(1);
      await release(google);
      await openExternal.mock.results[0].value;
      return seen.pages[1].text;
    };
    expect(await run((google) => google.finish("app.getwink.dev"))).toContain('<meta http-equiv="refresh" content="1;url=https://app.getwink.dev/">');
    expect(await run((google) => google.finish("wink.test"))).toContain('<meta http-equiv="refresh" content="1;url=https://wink.test/">');
    expect(await run((google) => google.finish("wink.edwardyi.dev"), "wink.edwardyi.dev")).toContain('<meta http-equiv="refresh" content="1;url=https://app.getwink.dev/">');
    expect(await run((google) => google.finish("app.getwink.dev"), null)).toContain('<meta http-equiv="refresh" content="1;url=https://app.getwink.dev/">');
    expect(await run((google) => google.finish("evil.example"))).not.toMatch(/refresh|evil/);
    expect(await run((google) => google.finish("wink.test"), null)).not.toContain("refresh");
    expect(await run((google) => google.finish(["app.getwink.dev"]))).not.toContain("refresh");
    for (const bad of ["https://evil.example/", "evil.example/x", "evil.example?x", "user@evil.example", "localhost", ""]) {
      expect(await run((google) => google.finish(bad))).not.toMatch(/refresh|evil/);
    }
    // The saved spelling can differ from the one the server reports; both name the same relay.
    for (const [saved, base] of [["Relay.Example", "relay.example"], [" relay.example ", "relay.example"], ["relay.example.", "relay.example"], ["relay.xn--p1ai", "relay.xn--p1ai"], ["relay.рф", "relay.xn--p1ai"], ["relay.lab2", "relay.lab2"]]) {
      expect(await run((google) => google.finish(base), saved)).toContain(`<meta http-equiv="refresh" content="1;url=https://${base}/">`);
    }
    for (const bad of ["other.test", "child.relay.example", "name@relay.example", "relay.example:443", "xn--rel-7cd.example", "relay.example.", "//relay.example", "Relay.Example"]) {
      expect(await run((google) => google.finish(bad), "relay.example")).not.toContain("refresh");
    }
    expect(await run((google) => google.finish(null))).not.toContain("refresh");
    expect(await run((google) => google.cancel())).not.toContain("refresh");
    expect(await run((google) => google.signOut())).not.toContain("refresh");
    expect(await run(async (google) => {
      await google.signIn().catch(() => {});
      google.finish("app.getwink.dev");
    })).not.toContain("refresh");
  });

  it("serves the tab at once without hold", async () => {
    const { openExternal, seen } = browser();
    const google = createGoogleAccountController({ client: CLIENT, openExternal, fetch: tokenEndpoint().fetch, saveSession: vi.fn(), clearSession: vi.fn() });
    await google.signIn({ hold: "yes" });
    await openExternal.mock.results[0].value;
    expect(seen.pages[1].text).toContain("signed in");
    expect(seen.pages[1].text).not.toContain("refresh");
  });

  it("keeps tokens out of logs and results", async () => {
    const log = vi.fn();
    const google = createGoogleAccountController({
      client: CLIENT,
      openExternal: browser().openExternal,
      fetch: tokenEndpoint().fetch,
      saveSession: async () => {
        throw new Error("store failed for refresh-SECRET");
      },
      clearSession: vi.fn(),
      log,
    });
    const result = await google.signIn();
    expect(result).toEqual({ ok: false, error: "store-failed" });
    const written = JSON.stringify([result, log.mock.calls]);
    for (const secret of ["refresh-SECRET", "access-SECRET", CLIENT.secret]) expect(written).not.toContain(secret);
  });

  it("signs out with no network call", async () => {
    const fetch = vi.fn();
    const clearSession = vi.fn();
    const openExternal = vi.fn();
    const google = createGoogleAccountController({ client: CLIENT, openExternal, fetch, saveSession: vi.fn(), clearSession });
    expect(await google.signOut()).toEqual({ ok: true });
    expect(clearSession).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("does nothing without a client", async () => {
    const openExternal = vi.fn();
    const fetch = vi.fn();
    const google = createGoogleAccountController({ client: null, openExternal, fetch, saveSession: vi.fn(), clearSession: vi.fn() });
    expect(await google.signIn()).toEqual({ ok: false, error: "unavailable" });
    expect(openExternal).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reads the client from env, then the baked file, else none", () => {
    const baked = () => ({ id: "baked-id", secret: "baked-secret" });
    const missing = () => {
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    };
    expect(googleClient({ WINK_GOOGLE_CLIENT_ID: "env-id", WINK_GOOGLE_CLIENT_SECRET: "env-secret" }, baked)).toEqual({ id: "env-id", secret: "env-secret" });
    expect(googleClient({ WINK_GOOGLE_CLIENT_ID: "env-id" }, baked)).toEqual({ id: "baked-id", secret: "baked-secret" });
    expect(googleClient({}, missing)).toBeNull();
    expect(googleClient({}, () => ({ id: "only-id" }))).toBeNull();
  });

  it("reads the phone sign-in web client beside the desktop one", () => {
    const env = { WINK_GOOGLE_CLIENT_ID: "env-id", WINK_GOOGLE_CLIENT_SECRET: "env-secret", WINK_GOOGLE_WEB_CLIENT_ID: "env-web" };
    expect(googleClient(env, () => null)).toEqual({ id: "env-id", secret: "env-secret", webId: "env-web" });
    expect(googleClient({}, () => ({ id: "baked-id", secret: "baked-secret", webId: "baked-web" }))).toEqual({ id: "baked-id", secret: "baked-secret", webId: "baked-web" });
    expect(googleServerEnv({ id: "i", secret: "s", webId: "w" })).toEqual({ WINK_GOOGLE_CLIENT_ID: "i", WINK_GOOGLE_CLIENT_SECRET: "s", WINK_GOOGLE_WEB_CLIENT_ID: "w" });
    expect(googleClient({ ...env, WINK_TEAM_RELAY: " wink.example " }, () => null)).toEqual({ id: "env-id", secret: "env-secret", webId: "env-web", teamRelay: "wink.example" });
    expect(googleClient({}, () => ({ id: "baked-id", secret: "baked-secret", teamRelay: "wink.example" }))).toEqual({ id: "baked-id", secret: "baked-secret", teamRelay: "wink.example" });
    expect(googleServerEnv({ id: "i", secret: "s", teamRelay: "wink.example" })).toEqual({ WINK_GOOGLE_CLIENT_ID: "i", WINK_GOOGLE_CLIENT_SECRET: "s", WINK_TEAM_RELAY: "wink.example" });
    const owner = "Owner@Example.com";
    const ownerHash = createHash("sha256").update(owner.toLowerCase()).digest("hex");
    const withOwner = googleClient({ ...env, WINK_TEAM_OWNER: ` ${owner} ` }, () => null);
    expect(withOwner.teamOwner).toBe(ownerHash);
    expect(JSON.stringify(withOwner)).not.toContain(owner.toLowerCase());
    expect(googleClient({}, () => ({ id: "baked-id", secret: "baked-secret", teamOwner: ownerHash })).teamOwner).toBe(ownerHash);
    expect(googleServerEnv({ id: "i", secret: "s", teamOwner: ownerHash })).toEqual({ WINK_GOOGLE_CLIENT_ID: "i", WINK_GOOGLE_CLIENT_SECRET: "s", WINK_TEAM_OWNER: ownerHash });
  });

  it("hands the server the client and never the stored session", () => {
    const googleAccount = { refreshToken: "refresh-token-SECRET", sub: "s", email: "e@x.com" };
    for (const credentials of [{ googleAccount }, {}]) {
      const env = googleServerEnv(CLIENT, credentials);
      expect(env).toEqual({ WINK_GOOGLE_CLIENT_ID: CLIENT.id, WINK_GOOGLE_CLIENT_SECRET: CLIENT.secret });
      expect(JSON.stringify(env)).not.toContain("refresh-token-SECRET");
      expect(env).not.toHaveProperty("OMB_GOOGLE_ACCOUNT_TOKEN");
    }
    expect(googleServerEnv(null, { googleAccount })).toEqual({});
  });
});

describe("Google session delivery", () => {
  it.each([null, { refreshToken: "r", sub: "s", email: "e@x.com" }])("pushes %j over the parent port without HTTP", async (session) => {
    let serverProc = { postMessage: vi.fn() };
    const original = serverProc;
    const fetch = vi.fn();
    const push = createGoogleSessionPush({ isPackaged: true, getServerProcess: () => serverProc, getToken: () => null, getPort: () => 1234, fetch });
    serverProc = { postMessage: vi.fn() };
    await push(session);
    expect(serverProc.postMessage).toHaveBeenCalledExactlyOnceWith({ type: "orbit:google-account", session });
    expect(original.postMessage).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("adds a fresh ID token to the pushed session only when given one", async () => {
    const serverProc = { postMessage: vi.fn() };
    const push = createGoogleSessionPush({ isPackaged: true, getServerProcess: () => serverProc, getToken: () => null, getPort: () => 1234 });
    const session = { refreshToken: "r", sub: "s", email: "e@x.com" };
    await push(session, "id-token");
    await push(session);
    await push(null, "id-token");
    expect(serverProc.postMessage.mock.calls.map(([message]) => message.session)).toEqual([{ ...session, idToken: "id-token" }, session, null]);
    expect(session).not.toHaveProperty("idToken");
  });

  it("uses the current token and port for dev PUT and DELETE", async () => {
    let token = null;
    let port = 1234;
    const fetch = vi.fn(async () => ({ ok: true }));
    const getServerProcess = vi.fn();
    const push = createGoogleSessionPush({ isPackaged: false, getServerProcess, getToken: () => token, getPort: () => port, fetch });
    await push(null);
    expect(fetch).not.toHaveBeenCalled();
    token = "first";
    const session = { refreshToken: "r", sub: "s", email: "e@x.com" };
    await push(session);
    expect(fetch).toHaveBeenLastCalledWith("http://127.0.0.1:1234/api/internal/google-account", expect.objectContaining({
      method: "PUT", headers: { Authorization: "Bearer first", "content-type": "application/json" }, redirect: "error", body: JSON.stringify(session),
    }));
    token = "second";
    port = 2345;
    await push(null);
    expect(fetch).toHaveBeenLastCalledWith("http://127.0.0.1:2345/api/internal/google-account", expect.objectContaining({
      method: "DELETE", headers: { Authorization: "Bearer second" }, redirect: "error",
    }));
    expect(fetch.mock.calls.at(-1)[1]).not.toHaveProperty("body");
    expect(getServerProcess).not.toHaveBeenCalled();
  });

  it("logs failed session pushes without rejecting", async () => {
    const log = vi.fn();
    const fetch = vi.fn().mockResolvedValueOnce({ ok: false, status: 503 }).mockRejectedValueOnce(new Error("offline"));
    const push = createGoogleSessionPush({ isPackaged: false, getServerProcess: vi.fn(), getToken: () => "token", getPort: () => 1234, fetch, log });
    await expect(push(null)).resolves.toBeUndefined();
    await expect(push(null)).resolves.toBeUndefined();
    expect(log.mock.calls).toEqual([["google account sync failed: HTTP 503"], ["google account sync failed: offline"]]);
    const packaged = createGoogleSessionPush({ isPackaged: true, getServerProcess: () => ({ postMessage: () => { throw new Error("closed"); } }), log });
    await expect(packaged(null)).resolves.toBeUndefined();
    expect(log).toHaveBeenLastCalledWith("google account sync failed: closed");
  });

  it("pushes again only when a new dev server process answers", async () => {
    vi.useFakeTimers();
    try {
      const pids = [1, 1, null, 2, 2];
      const fetch = vi.fn(async () => {
        const pid = pids.shift();
        if (pid === null) throw new Error("down");
        return { json: async () => ({ pid }) };
      });
      const push = vi.fn(async () => {});
      const stop = watchDevServer({ getPort: () => 1234, push, fetch, intervalMs: 100 });
      await vi.advanceTimersByTimeAsync(0);
      expect(push).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      expect(push).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      expect(push).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(100);
      expect(push).toHaveBeenCalledOnce();
      expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:1234/api/health", expect.anything());
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the boot session out of the server env and pushes the live account", () => {
    const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
    const signin = readFileSync(new URL("./google-signin.mjs", import.meta.url), "utf8");
    expect(signin.includes("OMB_GOOGLE_ACCOUNT_TOKEN")).toBe(false);
    expect(main.includes("OMB_GOOGLE_ACCOUNT_TOKEN")).toBe(false);
    expect(main.includes("googleServerEnv(GOOGLE_CLIENT,")).toBe(false);
    expect(main.includes("pushGoogleSession(secureCredentials.googleAccount ?? null)")).toBe(true);
  });

  it("lets a held tab go when the app quits", () => {
    const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
    expect(main).toContain('app.on("before-quit", (e) => e.defaultPrevented || googleAccount.cancel());');
  });
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
}

describe("Google session persistence", () => {
  it("clears after a pending save and pushes null last", async () => {
    const begun = deferred();
    const release = deferred();
    let stored = null;
    const pushes = [];
    const clearSession = vi.fn(async () => { stored = null; pushes.push(null); });
    const google = createGoogleAccountController({
      client: CLIENT, openExternal: browser().openExternal, fetch: tokenEndpoint().fetch,
      saveSession: async (session) => {
        begun.resolve();
        await release.promise;
        stored = session;
        pushes.push(session);
      },
      clearSession,
    });
    const older = google.signIn();
    await begun.promise;
    const out = google.signOut();
    await Promise.resolve();
    const clearedEarly = clearSession.mock.calls.length;
    release.resolve();
    await Promise.all([older, out]);
    expect(clearedEarly).toBe(0);
    expect(stored).toBeNull();
    expect(pushes.at(-1)).toBeNull();
  });

  it("saves the newer account after a pending older save", async () => {
    const begun = deferred();
    const release = deferred();
    const exchanged = deferred();
    let stored;
    let calls = 0;
    const endpoint = tokenEndpoint();
    const fetch = vi.fn(async (...args) => {
      const response = await endpoint.fetch(...args);
      const body = await response.json();
      if (++calls === 2) {
        body.id_token = idToken({ iss: "accounts.google.com", aud: CLIENT.id, sub: "sub-2", email: "new@example.com" });
        exchanged.resolve();
      }
      return new Response(JSON.stringify(body));
    });
    const google = createGoogleAccountController({
      client: CLIENT, openExternal: browser().openExternal, fetch, clearSession: vi.fn(),
      saveSession: async (session) => {
        if (session.sub === "sub-1") { begun.resolve(); await release.promise; }
        stored = session;
      },
    });
    const older = google.signIn();
    await begun.promise;
    const newer = google.signIn();
    await exchanged.promise;
    await new Promise((resolve) => setTimeout(resolve, 20));
    release.resolve();
    await Promise.all([older, newer]);
    expect(stored.email).toBe("new@example.com");
  });

  it("skips an aborted save queued behind a clear", async () => {
    const begun = deferred();
    const release = deferred();
    const exchanged = deferred();
    const endpoint = tokenEndpoint();
    const saveSession = vi.fn();
    const google = createGoogleAccountController({
      client: CLIENT, openExternal: browser().openExternal,
      fetch: async (...args) => { const response = await endpoint.fetch(...args); exchanged.resolve(); return response; },
      saveSession,
      clearSession: async () => { begun.resolve(); await release.promise; },
    });
    const out = google.signOut();
    await begun.promise;
    const run = google.signIn();
    await exchanged.promise;
    await new Promise((resolve) => setTimeout(resolve, 20));
    google.cancel();
    release.resolve();
    await out;
    expect(await run).toEqual({ ok: false, error: "cancelled" });
    expect(saveSession).not.toHaveBeenCalled();
  });
});
