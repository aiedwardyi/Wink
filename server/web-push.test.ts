import { createDecipheriv, createECDH, createHmac, createPublicKey, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { botNotifyIconPath } from "../shared/bot-avatar.ts";
import { buildNotification } from "./notify.ts";
import { PhoneDevices } from "./phone-devices.ts";
import { pingForMailbox, pingForNotification } from "./phone-ping.ts";
import { roomPing } from "./rooms/alerts.ts";
import {
  WEB_PUSH_KEYS_FILE,
  WEB_PUSH_SUBS_FILE,
  addPushSubscription,
  encryptPushPayload,
  loadOrCreateVapidKeys,
  loadPushSubscriptions,
  pushPayload,
  pushServiceEndpoint,
  pushSubscriptionSchema,
  removePhonePushSubscriptions,
  removePushSubscription,
  sendWebPush,
  sendWebPushToDevices,
  testPushPayload,
  vapidAuthorization,
} from "./web-push.ts";

// RFC 8291 section 5 and appendix A.
const rfc = {
  plaintext: "When I grow up, I want to be a watermelon",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  result:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};
const b64 = (value: string) => Buffer.from(value, "base64url");
const hmac = (key: Buffer, data: Buffer) => createHmac("sha256", key).update(data).digest();

function decryptAsUserAgent(record: Buffer): string {
  const salt = record.subarray(0, 16);
  const idlen = record[20]!;
  const asPublic = record.subarray(21, 21 + idlen);
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(b64(rfc.uaPrivate));
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), b64(rfc.uaPublic), asPublic, Buffer.from([1])]);
  const prk = hmac(salt, hmac(hmac(b64(rfc.auth), ecdh.computeSecret(asPublic)), keyInfo));
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01")).subarray(0, 12);
  const body = record.subarray(21 + idlen);
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(body.subarray(-16));
  const plain = Buffer.concat([decipher.update(body.subarray(0, -16)), decipher.final()]);
  expect(plain.at(-1)).toBe(2);
  return plain.subarray(0, -1).toString();
}

describe("encryptPushPayload", () => {
  it("matches the RFC 8291 test vector", () => {
    const record = encryptPushPayload(
      Buffer.from(rfc.plaintext),
      { p256dh: rfc.uaPublic, auth: rfc.auth },
      { senderPrivateKey: b64(rfc.asPrivate), salt: b64(rfc.salt) },
    );
    expect(record.toString("base64url")).toBe(rfc.result);
  });

  it("round-trips with a fresh sender key and salt", () => {
    const a = encryptPushPayload(Buffer.from("héllo"), { p256dh: rfc.uaPublic, auth: rfc.auth });
    const b = encryptPushPayload(Buffer.from("héllo"), { p256dh: rfc.uaPublic, auth: rfc.auth });
    expect(a.equals(b)).toBe(false);
    expect(a.readUInt32BE(16)).toBe(4096);
    expect(decryptAsUserAgent(a)).toBe("héllo");
  });
});

describe("vapid", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omb-web-push-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("generates the key pair once and reuses it", () => {
    const keys = loadOrCreateVapidKeys(dir);
    expect(b64(keys.publicKey)).toHaveLength(65);
    expect(b64(keys.privateKey)).toHaveLength(32);
    expect(loadOrCreateVapidKeys(dir)).toEqual(keys);
    writeFileSync(join(dir, WEB_PUSH_KEYS_FILE), "{nope");
    expect(loadOrCreateVapidKeys(dir).publicKey).not.toBe(keys.publicKey);
  });

  it("signs an ES256 JWT for the push service origin", () => {
    const keys = loadOrCreateVapidKeys(dir);
    const header = vapidAuthorization("https://fcm.googleapis.com/fcm/send/abc", keys, "https://pc.tail.ts.net", 1_700_000_000_000);
    const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header);
    expect(match).not.toBeNull();
    const [, head, claims, signature, k] = match!;
    expect(k).toBe(keys.publicKey);
    expect(JSON.parse(b64(head!).toString())).toEqual({ typ: "JWT", alg: "ES256" });
    expect(JSON.parse(b64(claims!).toString())).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: 1_700_000_000 + 12 * 60 * 60,
      sub: "https://pc.tail.ts.net",
    });
    const pub = b64(keys.publicKey);
    const key = createPublicKey({
      key: { kty: "EC", crv: "P-256", x: pub.subarray(1, 33).toString("base64url"), y: pub.subarray(33).toString("base64url") },
      format: "jwk",
    });
    const sig = b64(signature!);
    expect(sig).toHaveLength(64);
    expect(verify("sha256", Buffer.from(`${head}.${claims}`), { key, dsaEncoding: "ieee-p1363" }, sig)).toBe(true);
    expect(verify("sha256", Buffer.from(`${head}.${claims}x`), { key, dsaEncoding: "ieee-p1363" }, sig)).toBe(false);
  });
});

describe("subscription store", () => {
  let dir: string;
  const sub = (id: string) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${id}`, keys: { p256dh: rfc.uaPublic, auth: rfc.auth } });
  const payload = { title: "t", body: "b", tag: "x", url: "/", icon: "/app-icon-192.png?v=2" };
  const signedIn = () => true;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omb-web-push-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps one entry per endpoint and removes by endpoint", () => {
    expect(loadPushSubscriptions(dir)).toEqual([]);
    addPushSubscription(dir, sub("a"));
    addPushSubscription(dir, sub("b"));
    addPushSubscription(dir, { ...sub("a"), keys: { p256dh: rfc.uaPublic, auth: "bmV3" } });
    expect(loadPushSubscriptions(dir).map((s) => [s.endpoint, s.keys.auth])).toEqual([
      ["https://fcm.googleapis.com/fcm/send/b", rfc.auth],
      ["https://fcm.googleapis.com/fcm/send/a", "bmV3"],
    ]);
    removePushSubscription(dir, "https://fcm.googleapis.com/fcm/send/b");
    expect(loadPushSubscriptions(dir).map((s) => s.endpoint)).toEqual(["https://fcm.googleapis.com/fcm/send/a"]);
  });

  it("keeps the newest choice when an older save arrives late, and takes one without a number as it comes", () => {
    const save = (group: string, sent?: number) => addPushSubscription(dir, pushSubscriptionSchema.parse({ ...sub("a"), on: [group], sent }), "phone-1");
    const on = () => loadPushSubscriptions(dir).map((s) => s.on);
    save("newer", 20);
    save("older", 10);
    expect(on()).toEqual([["newer"]]);
    save("newest", 21);
    expect(on()).toEqual([["newest"]]);
    save("no number");
    expect(on()).toEqual([["no number"]]);
    save("first number", 5);
    expect(on()).toEqual([["first number"]]);
  });

  it("accepts only browsers' push services as endpoints", () => {
    const ok = ["https://fcm.googleapis.com/fcm/send/a", "https://web.push.apple.com/Q", "https://updates.push.services.mozilla.com/wpush/v2/a", "https://wns2-par02p.notify.windows.com/w/?token=a"];
    const bad = ["https://attacker.example/x", "https://192.168.1.1/x", "http://fcm.googleapis.com/a", "https://fcm.googleapis.com:8443/a", "https://push.apple.com.attacker.example/a", "https://evilpush.apple.com.x/a", "not a url"];
    expect(ok.filter(pushServiceEndpoint)).toEqual(ok);
    expect(bad.filter(pushServiceEndpoint)).toEqual([]);
  });

  it("keeps the subscribing phone and drops only its entries", () => {
    addPushSubscription(dir, { ...sub("a"), phone: "forged" }, "phone-1");
    addPushSubscription(dir, sub("b"), "phone-2");
    addPushSubscription(dir, { ...sub("c"), phone: "phone-1" });
    expect(loadPushSubscriptions(dir).map((s) => [s.endpoint, s.phone])).toEqual([["https://fcm.googleapis.com/fcm/send/a", "phone-1"], ["https://fcm.googleapis.com/fcm/send/b", "phone-2"], ["https://fcm.googleapis.com/fcm/send/c", undefined]]);
    removePhonePushSubscriptions(dir, "phone-1");
    expect(loadPushSubscriptions(dir).map((s) => s.endpoint)).toEqual(["https://fcm.googleapis.com/fcm/send/b", "https://fcm.googleapis.com/fcm/send/c"]);
    removePhonePushSubscriptions(dir, "phone-3", true);
    expect(loadPushSubscriptions(dir).map((s) => s.endpoint)).toEqual(["https://fcm.googleapis.com/fcm/send/b"]);
  });

  it.each(["group-1", "joined:r1"])("names code in each language without sending it from %s", (chat) => {
    const ping = roomPing({ chat, threadId: chat, room: "Menu", name: "Mina", text: "```ts\nconst petals = 9;\n```" });
    const payload = pushPayload(ping, { botId: chat, threadId: chat }, chat);
    expect(payload.body).toMatch(/Mina: .*code/i);
    expect(payload.bodyKo).toMatch(/Mina: .*코드/);
    expect(JSON.stringify(payload)).not.toContain("petals");
  });

  it("keeps the guest label on code and the words around code", () => {
    const guest = { chat: "joined:r1", threadId: "joined:r1", room: "Menu", name: "Kim", guest: true } as const;
    for (const text of ["~~~js\nprivateValue()\n~~~", "`privateValue()`", "```\na\n```\n\n```\nb\n```", "- ~~~\n  privateValue()\n  ~~~", "> ```\n> privateValue()\n> ```"]) {
      expect(roomPing({ ...guest, text })).toMatchObject({ message: "(Guest) Kim: Code", messageKo: "(손님) Kim: 코드" });
    }
    expect(roomPing({ ...guest, text: "Ready\n```\nprivateValue()\n```" }).message).toBe("(Guest) Kim: Ready");
  });

  it.each(["group-1", "joined:r1"])("says guest on each phone in its language for %s", async (chat) => {
    for (const locale of ["en", "ko"] as const) addPushSubscription(dir, { ...sub(locale), on: [chat], locale });
    const ping = roomPing({ chat, threadId: chat, room: "Menu", guest: true, name: "Kim", text: "/Users/sam.lee/Clients/menu.pdf" });
    const heard: string[] = [];
    await sendWebPushToDevices(dir, pushPayload(ping, { botId: chat, threadId: chat }, chat), "https://pc.tail.ts.net", signedIn, undefined, async (_, init) => {
      heard.push(JSON.parse(decryptAsUserAgent(Buffer.from(init!.body as Uint8Array))).body);
      return new Response(null, { status: 201 });
    });
    expect(heard).toEqual(["(Guest) Kim: menu.pdf", "(손님) Kim: menu.pdf"]);
  });

  it("leaves both refusal lines for the browser even with a saved guest language", async () => {
    const bot = { id: "bot-1", name: "Scout", threadId: "thread-1" };
    const frame = buildNotification("routine-failed", bot, bot.threadId, "private", { safetyRefusal: "ChatGPT" })!;
    const alert = pushPayload(pingForNotification(frame)!, { botId: bot.id, threadId: bot.threadId });
    for (const locale of ["en", "ko"] as const) addPushSubscription(dir, { ...sub(locale), locale });
    const heard: unknown[] = [];
    await sendWebPushToDevices(dir, alert, "https://pc.tail.ts.net", signedIn, undefined, async (_, init) => {
      heard.push(JSON.parse(decryptAsUserAgent(Buffer.from(init!.body as Uint8Array))));
      return new Response(null, { status: 201 });
    });
    expect(heard).toEqual([alert, alert]);
  });

  it("ignores corrupt files and invalid entries", () => {
    writeFileSync(join(dir, WEB_PUSH_SUBS_FILE), "{nope");
    expect(loadPushSubscriptions(dir)).toEqual([]);
    writeFileSync(join(dir, WEB_PUSH_SUBS_FILE), JSON.stringify({ subscriptions: [{ endpoint: "http://x/y", keys: sub("a").keys }, { ...sub("ok"), pc: true }] }));
    expect(loadPushSubscriptions(dir).map((s) => s.endpoint)).toEqual(["https://fcm.googleapis.com/fcm/send/ok"]);
  });

  it("drops entries nobody holds and entries aimed off the push services", async () => {
    const offService = { endpoint: "https://attacker.example/x", keys: sub("x").keys };
    const stored = [sub("legacy"), { ...sub("pc"), pc: true }, { ...sub("phone"), phone: "phone-1" }, { ...offService, pc: true }];
    writeFileSync(join(dir, WEB_PUSH_SUBS_FILE), JSON.stringify({ subscriptions: stored }));
    expect(loadPushSubscriptions(dir).map((s) => s.endpoint)).toEqual([sub("pc").endpoint, sub("phone").endpoint]);
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 201 }));
    expect(await sendWebPush(offService, payload, loadOrCreateVapidKeys(dir), "https://pc.tail.ts.net", fetchImpl)).toMatchObject({ ok: false, gone: true });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("sends to a phone only while it is signed in, and forgets it after", async () => {
    addPushSubscription(dir, sub("live"), "phone-live");
    addPushSubscription(dir, sub("gone"), "phone-gone");
    addPushSubscription(dir, sub("pc"));
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 201 }));
    await sendWebPushToDevices(dir, payload, "https://pc.tail.ts.net", (phone) => phone === "phone-live", undefined, fetchImpl);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([sub("live").endpoint, sub("pc").endpoint]);
    expect(loadPushSubscriptions(dir).map((s) => s.endpoint)).toEqual([sub("live").endpoint, sub("pc").endpoint]);
  });

  it("drops subscriptions the push service answers 404 or 410, keeps the rest", async () => {
    for (const id of ["ok", "gone", "missing", "busy"]) addPushSubscription(dir, sub(id));
    const status: Record<string, number> = { ok: 201, gone: 410, missing: 404, busy: 503 };
    const fetchImpl = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => new Response(null, { status: status[String(url).split("/").pop()!] }));
    const warn = vi.fn();
    const results = await sendWebPushToDevices(dir, payload, "https://pc.tail.ts.net", signedIn, undefined, fetchImpl, warn);
    expect(results.map((r) => r.ok)).toEqual([true, false, false, false]);
    expect(loadPushSubscriptions(dir).map((s) => s.endpoint)).toEqual(["https://fcm.googleapis.com/fcm/send/ok", "https://fcm.googleapis.com/fcm/send/busy"]);
    expect(warn).toHaveBeenCalledTimes(1);
    const init = fetchImpl.mock.calls[0]![1]!;
    expect(init.headers).toMatchObject({ "content-encoding": "aes128gcm", ttl: "86400", urgency: "high" });
    expect(init.body).toBeInstanceOf(Uint8Array);
  });

  it("mutes bot replies and rooms for one phone and restores its room choices", async () => {
    const bot = { id: "bot-1", name: "Scout", threadId: "thread-1" };
    const reply = pushPayload(pingForNotification(buildNotification("done", bot, bot.threadId, "all set")!, 60_000)!, { botId: bot.id, threadId: bot.threadId });
    const phone = sub("a");
    const other = sub("b");
    const send = async (chat: string, group?: true) => {
      const fetchImpl = vi.fn(async (_url: string | URL | Request) => new Response(null, { status: 201 }));
      await sendWebPushToDevices(dir, { ...reply, chat, group }, "https://pc.tail.ts.net", signedIn, undefined, fetchImpl);
      return fetchImpl.mock.calls.map(([url]) => url);
    };
    addPushSubscription(dir, phone, "phone-a");
    addPushSubscription(dir, other, "phone-b");
    expect(await send(bot.id)).toEqual([phone.endpoint, other.endpoint]);
    const settings = { ...phone, on: ["group-2"] };
    addPushSubscription(dir, pushSubscriptionSchema.parse({ ...settings, muted: true }), "phone-a");
    expect(await send(bot.id)).toEqual([other.endpoint]);
    expect(await send("group-2", true)).toEqual([]);
    addPushSubscription(dir, pushSubscriptionSchema.parse({ ...settings, muted: false }), "phone-a");
    expect(await send(bot.id)).toEqual([other.endpoint, phone.endpoint]);
    expect(await send("group-1", true)).toEqual([]);
    expect(await send("group-2", true)).toEqual([phone.endpoint]);
  });

  it("sends a group's alert only to a device that switched it on", async () => {
    addPushSubscription(dir, sub("quiet"));
    addPushSubscription(dir, { ...sub("loud"), on: ["group-1", "joined:r1"] });
    const ping = { title: "Launch", message: "Mina: hi", icon: "" };
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 201 }));
    for (const chat of ["group-1", "group-2", "joined:r1", "joined:r2"])
      await sendWebPushToDevices(dir, pushPayload(ping, { botId: "bot-1", threadId: "thread-g" }, chat), "https://pc.tail.ts.net", signedIn, undefined, fetchImpl);
    await sendWebPushToDevices(dir, pushPayload(ping, { botId: "bot-1", threadId: "thread-1" }), "https://pc.tail.ts.net", signedIn, undefined, fetchImpl);
    expect(fetchImpl.mock.calls.map(([url]) => url.toString().split("/").at(-1))).toEqual(["loud", "loud", "quiet", "loud"]);
    const question = pushPayload(ping, { botId: "joined:r1", threadId: "joined:r1" });
    await sendWebPushToDevices(dir, question, "https://pc.tail.ts.net", signedIn, undefined, fetchImpl);
    expect(fetchImpl.mock.calls.slice(4).map(([url]) => url.toString().split("/").at(-1))).toEqual(["loud"]);
  });

  it("rings Chrome once while the installed Samsung app keeps its own sign-in", async () => {
    const phones = new PhoneDevices(dir);
    const old = phones.admit("Galaxy", "google", "owner");
    const chrome = phones.admit("Galaxy", "google", "owner");
    if (!old.ok || !chrome.ok) throw new Error("Sign-in failed");
    addPushSubscription(dir, { ...sub("samsung"), muted: true }, old.phone.id);
    addPushSubscription(dir, sub("chrome"), chrome.phone.id);
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 201 }));
    await sendWebPushToDevices(dir, payload, "https://pc.tail.ts.net", (id) => phones.paired(id), undefined, fetchImpl);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([sub("chrome").endpoint]);
    expect(phones.authenticate(old.token)?.phone.id).toBe(old.phone.id);
    expect(phones.authenticate(chrome.token)?.phone.id).toBe(chrome.phone.id);
  });

  it("sends a test to one device only", async () => {
    addPushSubscription(dir, sub("a"));
    addPushSubscription(dir, sub("b"));
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 201 }));
    await sendWebPushToDevices(dir, payload, "https://pc.tail.ts.net", signedIn, "https://fcm.googleapis.com/fcm/send/b", fetchImpl);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(["https://fcm.googleapis.com/fcm/send/b"]);
    expect(await sendWebPushToDevices(dir, payload, "https://pc.tail.ts.net", signedIn, "https://fcm.googleapis.com/fcm/send/none", fetchImpl)).toEqual([]);
  });
});

describe("pushPayload", () => {
  it.each([
    ["en", "Alerts from 5090 reach this phone."],
    ["ko", "5090에서 보낸 알림이 이 휴대폰에 도착했어요."],
  ] as const)("names the PC on a test alert (%s)", (locale, body) => {
    expect(testPushPayload("5090", "/face.png", locale)).toEqual({ title: "Wink", body, tag: "orbit:test", url: "/", icon: "/face.png" });
  });

  const bot = { id: "bot-1", name: "Scout", threadId: "thread-1" };
  const target = { botId: "bot-1", threadId: "thread-1" };

  it("sends both versions of the safety line without the engine diagnostic", () => {
    const frame = buildNotification("routine-failed", bot, "thread-1", "private", { safetyRefusal: "ChatGPT" })!;
    const payload = pushPayload(pingForNotification(frame)!, target);
    expect(payload.body).toContain("ChatGPT's safety check");
    expect(payload.bodyKo).toContain("ChatGPT 안전 검사");
    expect(JSON.stringify(payload)).not.toContain("private");
  });

  it("keeps names and messages intact in a Korean alarm and hides failure details", () => {
    const alert = buildNotification("question", bot, "thread-1", "Ready?")!;
    const ping = pingForNotification(alert, 1, { name: "Report {name}", unattended: true })!;
    expect(pushPayload(ping, alert)).toMatchObject({ titleKo: "Scout의 ‘Report {name}’ 알람에 도움이 필요해요", body: "Ready?" });
    const failed = buildNotification("routine-failed", bot, "thread-1", "private")!;
    expect(pushPayload(pingForNotification(failed)!, failed)).toMatchObject({
      titleKo: expect.stringContaining("알람"), bodyKo: expect.stringContaining("멈췄어요"),
    });
  });

  it.each(["FAIL", "BLOCKED"])("leaves the phone both languages for %s and keeps the worker's words", (status) => {
    const ping = pingForMailbox("Mina", `${status} CARD branch=x\nCheck the build.`, "/icon.png")!;
    const payload = pushPayload(ping, target);
    expect(payload.titleKo).toMatch(/^Mina.*[가-힣]/);
    expect(payload.bodyKo).toMatch(/^CARD.*[가-힣].*Check the build\.$/);
    expect(payload.guest).toBeUndefined();
  });

  it("follows the phone ping filters", () => {
    expect(pingForNotification(buildNotification("done", bot, "thread-1", "all set")!, 59_999)).toBeNull();
    expect(pingForMailbox("Scout", "DONE CARD branch=x", "/app-icon-192.png?v=2")).toBeNull();
    expect(pushPayload(pingForNotification(buildNotification("done", bot, "thread-1", "all set")!, 60_000)!, target)).toEqual({
      title: "Scout finished",
      body: "all set",
      tag: "openmausbot:bot-1",
      url: "/?bot=bot-1&thread=thread-1",
      icon: "/notify-icons/peach-white.png",
      chat: "bot-1",
      at: expect.any(Number),
    });
    expect(pushPayload(pingForMailbox("Scout", "FAIL CARD branch=x\ndetail", "/app-icon-192.png?v=2")!, target)).toMatchObject({
      title: "Scout: worker failed",
      body: "CARD failed: detail",
    });
  });

  it("publishes no part of a config key cut at the summary boundary", () => {
    const value = "Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z";
    const detail = `${"x".repeat(98)} ${JSON.stringify({ key: value })}`;
    const pings = [pingForNotification(buildNotification("approval", bot, "thread-1", detail)!)!, pingForMailbox("Scout", `FAIL C branch=x\n${detail.slice(5)}`, "/app-icon-192.png?v=2")!];
    for (const ping of pings) expect(JSON.stringify(pushPayload(ping, target))).not.toMatch(/Ab3dEf6h/);
  });

  it("redacts secrets and encodes the open url", () => {
    const token = `ghp_${"a".repeat(36)}`;
    const payload = pushPayload({ title: `leaked ${token}`, message: `token=${token}`, icon: "/app-icon-192.png?v=2" }, { botId: "b&1", threadId: "t 1" });
    expect(JSON.stringify(payload)).not.toContain(token);
    expect(new URLSearchParams(payload.url.slice(2)).get("bot")).toBe("b&1");
  });

  it("carries the sending bot's icon for every notifying moment", () => {
    const face = { ...bot, avatarCrop: "mascot", mascotStyle: "icon-05" };
    for (const kind of ["approval", "question", "takeover", "done", "routine-failed"] as const) {
      expect(pushPayload(pingForNotification(buildNotification(kind, face, "thread-1", "detail")!, 60_000)!, target).icon)
        .toBe("/avatars/icon-05-ledger-white.png");
    }
  });

  it("gives a worker report the source bot's icon, not the teacher's", () => {
    const source = { id: "worker", name: "Builder", threadId: "t-w", mascotStyle: "pill", color: "orange" };
    const teacher = { botId: "teacher", threadId: "t-t" };
    const payload = pushPayload(pingForMailbox(source.name, "FAIL CARD branch=x\ndetail", botNotifyIconPath(source))!, teacher);
    expect(payload).toMatchObject({ title: "Builder: worker failed", tag: "openmausbot:teacher", icon: "/notify-icons/pill-orange.png" });
  });

  it("names a room alert by its room", () => {
    expect(pushPayload(pingForNotification(buildNotification("done", bot, "thread-g", "hi")!, 60_000)!, { botId: "bot-1", threadId: "thread-g" }, "group-1").chat).toBe("group-1");
  });

  it("tags each room on its own and opens a joined room by its id", () => {
    const ping = { title: "Launch", message: "Mina: hi", icon: "" };
    const host = pushPayload(ping, { botId: "group-1", threadId: "thread-g" }, "group-1");
    const joined = pushPayload(ping, { botId: "joined:r1", threadId: "joined:r1" }, "joined:r1");
    expect(host).toMatchObject({ tag: "openmausbot:group-1", url: "/?bot=group-1&thread=thread-g", chat: "group-1" });
    expect(joined).toMatchObject({ tag: "openmausbot:joined:r1", url: "/?room=r1", chat: "joined:r1" });
  });

  it("wires the icon into the mailbox ping and the test push", () => {
    const index = readFileSync(join(import.meta.dirname, "index.ts"), "utf8");
    expect(index).toContain("pingForMailbox(source.name || source.id, text, botNotifyIconPath(source))");
    expect(index).toContain("const icon = botNotifyIconPath(body.data.botId === undefined ? undefined : store.bot(body.data.botId));");
    expect(index).toContain("testPushPayload(thisPcName(), icon, body.data.locale)");
  });

  it("keeps a max-length Korean ping with its icon inside one push record", () => {
    const id = "123e4567-e89b-12d3-a456-426614174000";
    const korean = { id, threadId: id, name: "한".repeat(100), avatarUrl: `/api/attachments/${id}.webp`, avatarCrop: "square" };
    const detail = "가나다라마바사아자차카타파하".repeat(40);
    const pings = [
      ...(["approval", "question", "takeover", "done", "routine-failed"] as const).map(
        (kind) => pingForNotification(buildNotification(kind, korean, id, detail)!, 60_000)!,
      ),
      pingForMailbox(korean.name, `BLOCKED ${"닉".repeat(40)} branch=x\n${detail}`, botNotifyIconPath(korean))!,
    ];
    for (const ping of pings) {
      const payload = pushPayload(ping, { botId: id, threadId: id }, id);
      expect(payload.icon).toBe(korean.avatarUrl);
      expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThan(3993);
    }
  });
});
