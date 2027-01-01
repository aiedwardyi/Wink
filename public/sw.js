// Push worker. An open the network has not answered in SHELL_WAIT_MS gets the last app page and its
// hashed assets; every network answer refreshes that copy. On a relay origin a page load that
// cannot reach the PC at all gets offline.html. Bot and profile pictures the page names are kept
// for the next open (src/lib/avatar-keep.ts).
// A new name makes an installed worker update and fetch the current offline page.
const OFFLINE_CACHE = "wink-offline-v5";
const OFFLINE_URL = "/offline.html";
const SHELL_CACHE = "wink-shell-v1";
const SHELL_URL = "/";
const SHELL_WAIT_MS = 500;
const SHELL_ENTRY = /<script\b[^>]*\bsrc="\/assets\/index-[\w-]+\.js"/;
const SHELL_ASSET = /\b(?:src|href)="(\/assets\/[^"?#]+)"/g;
const FACE_CACHE = "wink-faces-v1";
const FACE_CAP = 25 * 1024 * 1024;
const FACE_PATH = /^\/(?:avatars|notify-icons|api\/attachments)\//;
const RELAY_ORIGIN = /^[a-z2-7]{16}\./.test(self.location.hostname) && !self.location.hostname.endsWith(".ts.net");

let keeping = Promise.resolve();
let facing = Promise.resolve();
// Bumped on sign-out: names that came before it never write after it.
let faceEpoch = 0;

async function storeShell(response) {
  if (response.redirected || response.type === "opaqueredirect" || (response.status >= 300 && response.status < 500)) {
    await Promise.all([caches.delete(SHELL_CACHE), dropFaces()]);
    return;
  }
  if (!response.ok) return;
  const html = await response.text();
  if (!SHELL_ENTRY.test(html)) return;
  const assets = new Set(Array.from(html.matchAll(SHELL_ASSET), (match) => match[1]));
  const cache = await caches.open(SHELL_CACHE);
  const missing = [];
  for (const asset of assets) if (!(await cache.match(asset))) missing.push(asset);
  // The page goes in only after every file it names, so a cached page never asks for one the cache lacks.
  await cache.addAll(missing);
  await cache.put(SHELL_URL, new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }));
  for (const key of await cache.keys()) {
    const path = new URL(key.url).pathname;
    if (path !== SHELL_URL && !assets.has(path)) await cache.delete(key);
  }
}

function keepShell(response) {
  keeping = keeping.then(() => storeShell(response)).catch(() => {});
  return keeping;
}

async function cachedShell() {
  return (await caches.open(SHELL_CACHE)).match(SHELL_URL);
}

function offline() {
  return RELAY_ORIGIN ? caches.open(OFFLINE_CACHE).then((cache) => cache.match(OFFLINE_URL)).then((page) => page ?? Response.error()) : Response.error();
}

async function navigate(event, app) {
  const network = Promise.resolve(event.preloadResponse).then((preloaded) => preloaded ?? fetch(event.request));
  if (!app) return network.catch(offline);
  // Attached before anything hands the response on, so the copy is taken before the page reads the body.
  event.waitUntil(network.then((response) => keepShell(response.clone()), () => {}));
  const slow = await Promise.race([
    network.then(() => false, () => false),
    new Promise((resolve) => setTimeout(resolve, SHELL_WAIT_MS, true)),
  ]);
  return (slow && (await cachedShell())) || network.catch(offline);
}

async function shellAsset(request) {
  return (await (await caches.open(SHELL_CACHE)).match(request.url)) ?? fetch(request);
}

function dropFaces() {
  faceEpoch += 1;
  return caches.delete(FACE_CACHE);
}

// Only the pictures the page named, so a chat picture is never kept. Each new copy is checked with the PC,
// so a page still open on a signed-out session keeps nothing.
async function keepFaces(paths, epoch) {
  const named = new Set();
  for (const path of paths) {
    const url = new URL(path, self.location.origin);
    if (url.origin === self.location.origin && FACE_PATH.test(url.pathname)) named.add(url.href);
  }
  if (epoch !== faceEpoch) return;
  const cache = await caches.open(FACE_CACHE);
  let total = 0;
  for (const key of await cache.keys()) {
    if (named.delete(key.url)) total += Number((await cache.match(key.url))?.headers.get("content-length")) || 0;
    else await cache.delete(key);
  }
  for (const url of named) {
    const response = await fetch(url, { cache: "no-cache" }).catch(() => null);
    if (!response?.ok || response.redirected) continue;
    const body = await response.blob();
    if (epoch !== faceEpoch) return;
    if (total + body.size > FACE_CAP) continue;
    total += body.size;
    const type = response.headers.get("content-type");
    await cache.put(url, new Response(body, { headers: { ...(type && { "content-type": type }), "content-length": String(body.size) } }));
  }
}

async function face(request) {
  return (await caches.match(request.url, { cacheName: FACE_CACHE })) ?? fetch(request);
}

self.addEventListener("install", (event) => {
  self.skipWaiting();
  // Not waited for: push cannot turn on before the install ends, and every page load saves the page again.
  fetch(SHELL_URL, { cache: "no-store" }).then(keepShell, () => {});
  if (RELAY_ORIGIN) event.waitUntil(caches.open(OFFLINE_CACHE).then((cache) => cache.add(new Request(OFFLINE_URL, { cache: "reload" }))));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([
      self.registration.navigationPreload?.enable(),
      caches.keys().then((names) => Promise.all(names.filter((name) => name.startsWith("wink-offline-") && name !== OFFLINE_CACHE).map((name) => caches.delete(name)))),
    ]),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || /^\/guest(?:\.html)?$/i.test(url.pathname)) return;
  const app = url.pathname === SHELL_URL;
  if (request.mode === "navigate") {
    if (app || RELAY_ORIGIN) event.respondWith(navigate(event, app));
  } else if (request.method === "GET" && url.pathname.startsWith("/assets/")) {
    event.respondWith(shellAsset(request));
  } else if (request.method === "GET" && request.destination === "image" && FACE_PATH.test(url.pathname)) {
    event.respondWith(face(request));
  }
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "wink-call-locale") {
    return event.waitUntil(caches.open(CALL_CACHE).then(cache => cache.put(LOCALE, new Response(event.data.locale))));
  }
  if (event.data?.type === "wink-faces-drop") return event.waitUntil(dropFaces());
  if (event.data?.type !== "wink-faces" || !Array.isArray(event.data.paths)) return;
  const epoch = faceEpoch;
  facing = facing.then(() => keepFaces(event.data.paths, epoch)).catch(() => {});
  event.waitUntil(facing);
});

const CALL_CACHE = "wink-calls-v1";
const LOCALE = "/call-locale";
const CALL_VIBRATE = [1000, 500, 1000, 500, 1000, 500, 1000];
const CALL_KEEP_MS = 10 * 60_000;
const callKey = (id) => `/call/${encodeURIComponent(id)}`;

// The worker sleeps between rings, so a call already picked up or put off is kept in a cache.
async function callHandled(id) {
  return Boolean(id && (await (await caches.open(CALL_CACHE)).match(callKey(id))));
}

async function handleCall(id) {
  if (!id) return;
  const cache = await caches.open(CALL_CACHE);
  const now = Date.now();
  for (const key of await cache.keys()) {
    if (new URL(key.url, self.location.origin).pathname === LOCALE) continue;
    const at = Number((await cache.match(key))?.headers.get("x-handled-at"));
    if (!(now - at < CALL_KEEP_MS)) await cache.delete(key);
  }
  await cache.put(callKey(id), new Response("", { headers: { "x-handled-at": String(now) } }));
}

// Android loads the large icon outside the page. Give it pixels, so it needs no session of its own.
async function callerIcon(path) {
  const url = new URL(path, self.location.origin);
  if (url.origin !== self.location.origin || !FACE_PATH.test(url.pathname)) return path;
  const epoch = faceEpoch;
  const response = await face(new Request(url, { credentials: "same-origin", redirect: "error" }));
  if (!response.ok || response.redirected) return path;
  const bitmap = await createImageBitmap(await response.blob());
  try {
    const canvas = new OffscreenCanvas(192, 192);
    const ctx = canvas.getContext("2d");
    const side = Math.min(bitmap.width, bitmap.height);
    ctx.beginPath();
    ctx.arc(96, 96, 96, 0, 2 * Math.PI);
    ctx.clip();
    ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 192, 192);
    const bytes = new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer());
    if (epoch !== faceEpoch) return path;
    return "data:image/png;base64," + btoa(Array.from(bytes, b => String.fromCharCode(b)).join(""));
  } finally {
    bitmap.close();
  }
}

async function prepareCall(data, locale) {
  const params = new URL(data.url, self.location.origin).searchParams;
  if (params.get("ring") !== data.call || !params.get("bot")) return;
  await fetch("/api/bots/" + encodeURIComponent(params.get("bot")) + "/call/ring", {
    method: "POST", credentials: "same-origin", redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: data.call, threadId: params.get("thread"), locale, prepare: true }),
  });
}

async function alertOptions(data, event) {
  let locale = self.navigator?.language?.startsWith("ko") ? "ko" : "en";
  if (data.call || data.titleKo || data.bodyKo) {
    const saved = await caches.open(CALL_CACHE).then(cache => cache.match(LOCALE)).catch(() => null);
    if (saved) locale = await saved.text();
  }
  const korean = locale === "ko";
  const options = {
    title: (korean && data.titleKo) || data.title || "Wink",
    body: (korean && (data.askKo || data.bodyKo)) || data.body || "",
    tag: data.tag,
    renotify: Boolean(data.tag),
    vibrate: [200, 100, 200],
    icon: data.icon || "/app-icon-192.png?v=2",
    badge: "/app-icon-192.png?v=2",
    data: { url: data.url || "/", chat: data.chat, at: data.at },
  };
  if (!data.call) return options;
  if (event && data.askKo && !(await callHandled(data.call))) event.waitUntil(prepareCall(data, locale).catch(() => {}));
  options.icon = await callerIcon(options.icon).catch(() => options.icon);
  if (await callHandled(data.call)) {
    // showNotification throws on a silent alert that vibrates.
    delete options.vibrate;
    return { ...options, renotify: false, silent: true };
  }
  const [answer, later] = (korean && data.actionsKo) || ["Answer", "Not now"];
  return {
    ...options,
    requireInteraction: true,
    vibrate: CALL_VIBRATE,
    actions: [{ action: "answer", title: answer }, { action: "later", title: later }],
    data: { ...options.data, call: data.call },
  };
}

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    // Malformed payloads still owe the user a visible notification.
  }
  event.waitUntil(
    alertOptions(data, event).then(({ title, ...options }) => self.registration.showNotification(title, options)).then(async () => {
      for (const client of await self.clients.matchAll({ type: "window", includeUncontrolled: true })) {
        client.postMessage({ type: "orbit-push" });
      }
    }),
  );
});

// The tap's time rides along so the page can time its open from the tap itself.
function withClickTime(url, t0) {
  const next = new URL(url);
  next.searchParams.set("t0", String(t0));
  return next.href;
}

self.addEventListener("notificationclick", (event) => {
  const t0 = Date.now();
  event.notification.close();
  const call = event.notification.data?.call;
  if (call && event.action === "later") return event.waitUntil(handleCall(call));
  const url = new URL(event.notification.data?.url || "/", self.location.origin).href;
  event.waitUntil(
    Promise.all([handleCall(call), self.clients.matchAll({ type: "window", includeUncontrolled: true })]).then(async ([, windows]) => {
      const open = windows.map((client) => ({ client, at: new URL(client.url) }))
        .find(({ at }) => at.origin === self.location.origin && at.pathname === SHELL_URL)?.client;
      if (!open) return self.clients.openWindow(withClickTime(url, t0));
      await open.focus();
      open.postMessage({ type: "orbit-open", url, t0 });
    }),
  );
});
