import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
const ORIGIN = "https://home.tail1234.ts.net";

it("a second ring that was answered during the photo load is silent", async () => {
  const self = { location: new URL(ORIGIN), addEventListener() {} };
  let answered = false;
  const cache = { match: async (path: string) => path === "/call/two" && answered ? new Response() : undefined };
  const caches = { open: async () => cache, match: cache.match };
  let finish!: (response: Response) => void;
  const photo = new Promise<Response>(resolve => { finish = resolve; });
  const fetch = vi.fn(() => photo);
  const alert = new Function("self", "caches", "fetch", source + "\nreturn alertOptions")(self, caches, fetch);
  const pending = alert({ call: "two", icon: "/api/attachments/bot.webp" });
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  answered = true;
  finish(new Response("", { status: 404 }));
  const result = await pending;
  expect(result.silent).toBe(true);
  expect(result.actions).toBeUndefined();
  expect(result.vibrate).toBeUndefined();
});

it("hands Android a local PNG for a closed relay call even when the PC cannot serve the WebP again", async () => {
  const origin = "https://abcdefghijklmnop.wink.example";
  const url = "/api/attachments/b1.webp";
  const saved = new Response(new Uint8Array([12]), { headers: { "Content-Type": "image/webp" } });
  const cache = { match: async (key: string) => key === origin + url ? saved : undefined };
  const caches = { open: async () => cache, match: cache.match };
  const bitmap = { width: 90, height: 90, close: vi.fn() };
  const drawImage = vi.fn();
  const context = { beginPath() {}, arc() {}, clip() {}, drawImage };
  class Canvas {
    getContext() { return context; }
    async convertToBlob() { return new Blob([new Uint8Array([42])], { type: "image/png" }); }
  }
  const self = { location: new URL(origin), addEventListener() {} };
  const alert = new Function("self", "caches", "fetch", "createImageBitmap", "OffscreenCanvas", source + "\nreturn alertOptions")(self, caches, vi.fn(), async () => bitmap, Canvas);
  const options = await alert({ call: "one", icon: url });
  expect(options.icon).toBe("data:image/png;base64,Kg==");
  expect(drawImage).toHaveBeenCalledOnce();
});

const page = (build: string) =>
  `<html><head><script type="module" crossorigin src="/assets/index-${build}.js"></script><link rel="stylesheet" crossorigin href="/assets/index-${build}.css"></head></html>`;

type Handler = (event: any) => void;

class FakeRequest {
  readonly method = "GET";
  readonly url: string;
  readonly mode: string;
  readonly destination: string;

  constructor(url: string, mode: string, destination = "") {
    this.url = url;
    this.mode = mode;
    this.destination = destination;
  }

  toString() {
    return this.url;
  }
}

function worker(serve: (path: string) => Response | Promise<Response>, origin = ORIGIN) {
  const handlers: Record<string, Handler> = {};
  const stores = new Map<string, Map<string, Response>>();
  const key = (input: string | FakeRequest) => new URL(String(input), origin).href;
  // the browser's own cache: force-cache answers from it without asking the PC
  const http = new Map<string, Response>();
  const fetch = async (input: string | FakeRequest, init?: { cache?: string }) => {
    const url = key(input);
    if (init?.cache === "force-cache" && http.has(url)) return http.get(url)!.clone();
    const response = await serve(new URL(url).pathname);
    if (response.ok) http.set(url, response.clone());
    return response;
  };
  const cache = (store: Map<string, Response>) => ({
    match: async (input: string) => store.get(key(input))?.clone(),
    put: async (input: string, response: Response) => void store.set(key(input), response),
    add: async (input: FakeRequest) => void store.set(key(input), await fetch(input)),
    addAll: async (inputs: string[]) => {
      const responses = await Promise.all(inputs.map((input) => fetch(input)));
      if (responses.some((response) => !response.ok)) throw new TypeError("addAll failed");
      responses.forEach((response, i) => store.set(key(inputs[i]), response));
    },
    keys: async () => [...store.keys()].map((url) => new FakeRequest(url, "same-origin")),
    delete: async (input: FakeRequest) => store.delete(key(input)),
  });
  const caches = {
    open: async (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map());
      return cache(stores.get(name)!);
    },
    delete: async (name: string) => stores.delete(name),
    match: async (input: string) => [...stores.values()].find((store) => store.has(key(input)))?.get(key(input))?.clone(),
  };
  const self = {
    location: new URL(origin),
    registration: { navigationPreload: { enable: async () => {} } },
    skipWaiting: () => {},
    addEventListener: (type: string, handler: Handler) => (handlers[type] = handler),
  };
  new Function("self", "caches", "fetch", source)(self, caches, fetch);

  const dispatch = (type: string, request?: FakeRequest, data?: { type: string; paths?: string[] }) => {
    let response: Promise<Response> | undefined;
    const waits: Promise<unknown>[] = [];
    handlers[type]?.({
      request,
      data,
      preloadResponse: Promise.resolve(undefined),
      respondWith: (value: Promise<Response>) => (response = value),
      waitUntil: (value: Promise<unknown>) => waits.push(value),
    });
    return { response, settled: () => Promise.all(waits) };
  };
  const shell = async () => (await (await caches.open("wink-shell-v1")).keys()).map((entry) => new URL(entry.url).pathname).sort();
  return {
    install: () => dispatch("install").settled(),
    saved: () => vi.waitFor(async () => expect(await shell()).toContain("/")),
    navigate: (path: string) => dispatch("fetch", new FakeRequest(origin + path, "navigate")),
    get: (path: string) => dispatch("fetch", new FakeRequest(origin + path, "cors")),
    image: (path: string) => dispatch("fetch", new FakeRequest(origin + path, "no-cors", "image")),
    name: (paths: string[]) => dispatch("message", undefined, { type: "wink-faces", paths }).settled(),
    drop: () => dispatch("message", undefined, { type: "wink-faces-drop" }).settled(),
    faces: async () => (await (await caches.open("wink-faces-v1")).keys()).map((entry) => new URL(entry.url).pathname).sort(),
    shell,
  };
}

function build(name: string) {
  return (path: string) => {
    if (path === "/") return new Response(page(name), { headers: { "content-type": "text/html" } });
    if (path === `/assets/index-${name}.js` || path === `/assets/index-${name}.css`) return new Response(`/* ${name} */`);
    return new Response("not found", { status: 404 });
  };
}

describe("service worker app shell", () => {
  it("installs without waiting for the page it saves, so phone notifications can turn on", async () => {
    const sw = worker(() => new Promise<Response>(() => {}));
    const installed = await Promise.race([sw.install().then(() => true), new Promise((resolve) => setImmediate(resolve, false))]);
    expect(installed).toBe(true);
  });

  it("answers an open the network leaves waiting with the saved page, then keeps the new build", async () => {
    let serve: (path: string) => Response | Promise<Response> = build("AAAA");
    const sw = worker((path) => serve(path));
    await sw.install();
    await sw.saved();
    expect(await sw.shell()).toEqual(["/", "/assets/index-AAAA.css", "/assets/index-AAAA.js"]);

    let wake!: () => void;
    const asleep = new Promise<void>((resolve) => (wake = resolve));
    serve = async (path) => {
      if (path === "/") await asleep;
      return build("BBBB")(path);
    };
    const started = Date.now();
    const open = sw.navigate("/?bot=b1&thread=t1");
    expect(await (await open.response!).text()).toContain("index-AAAA.js");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(await (await sw.get("/assets/index-AAAA.js").response!).text()).toBe("/* AAAA */");

    wake();
    await open.settled();
    expect(await sw.shell()).toEqual(["/", "/assets/index-BBBB.css", "/assets/index-BBBB.js"]);
    expect(await (await sw.navigate("/").response!).text()).toContain("index-BBBB.js");
  });

  it("keeps the old page when the new build's files cannot be stored", async () => {
    let serve = build("AAAA");
    const sw = worker((path) => serve(path));
    await sw.install();
    await sw.saved();
    serve = (path) => (path === "/" ? build("BBBB")(path) : new Response("gone", { status: 404 }));
    const open = sw.navigate("/");
    expect(await (await open.response!).text()).toContain("index-BBBB.js");
    await open.settled();
    expect(await sw.shell()).toEqual(["/", "/assets/index-AAAA.css", "/assets/index-AAAA.js"]);
  });

  it("drops the saved page when the PC sends the phone to pairing", async () => {
    let serve = build("AAAA");
    const sw = worker((path) => serve(path));
    await sw.install();
    await sw.saved();
    serve = () => Response.redirect(`${ORIGIN}/pair`, 302);
    await sw.navigate("/").settled();
    expect(await sw.shell()).toEqual([]);
  });

  it("leaves other pages and api calls to the network on a tailnet origin", () => {
    const sw = worker(build("AAAA"));
    expect(sw.navigate("/pair").response).toBeUndefined();
    expect(sw.navigate("/api/files/a.png").response).toBeUndefined();
    expect(sw.get("/api/bots").response).toBeUndefined();
  });
});

describe("service worker and a guest's page", () => {
  it.each([ORIGIN, "https://abcdefghijklmnop.relay.example"])("never answers it and never keeps it on %s", async (origin) => {
    const sw = worker(build("AAAA"), origin);
    await sw.navigate("/").settled();
    const kept = await sw.shell();
    expect(kept).toContain("/");
    for (const path of ["/guest", "/guest.html"]) {
      const open = sw.navigate(path);
      expect(open.response).toBeUndefined();
      await open.settled();
    }
    expect(await sw.shell()).toEqual(kept);
  });
});

describe("service worker pictures", () => {
  const A = "/api/attachments/123e4567-e89b-12d3-a456-426614174000.webp";
  const B = "/api/attachments/223e4567-e89b-12d3-a456-426614174000.webp";

  it("answers the pictures the page named while the PC does not answer, and leaves chat pictures to the network", async () => {
    let up = true;
    const sw = worker((path) => {
      if (!up) throw new TypeError("Failed to fetch");
      return new Response(`picture ${path}`, { headers: { "content-type": "image/webp" } });
    });
    await sw.name([A, "/avatars/icon-31.png", "https://elsewhere.test/api/attachments/x.webp", "/api/bots"]);
    expect(await sw.faces()).toEqual([A, "/avatars/icon-31.png"]);
    up = false;
    const face = await sw.image(A).response!;
    expect(await face.text()).toBe(`picture ${A}`);
    expect(face.headers.get("content-type")).toBe("image/webp");
    expect(await (await sw.image("/avatars/icon-31.png").response!).text()).toBe("picture /avatars/icon-31.png");
    await expect(sw.image(B).response!).rejects.toThrow("Failed to fetch");
    expect(sw.get(A).response).toBeUndefined();
  });

  it("keeps only the pictures named last, about 25 MB in all, a big photo included", async () => {
    const big = "x".repeat(13 * 1024 * 1024);
    const sw = worker(() => new Response(big));
    await sw.name([A, B]);
    expect(await sw.faces()).toEqual([A]);
    await sw.name([B]);
    expect(await sw.faces()).toEqual([B]);
  });

  it("never keeps a picture named before sign-out, even one still loading or queued when it came", async () => {
    let land!: () => void;
    const loading = new Promise<void>((resolve) => (land = resolve));
    const sw = worker(async (path) => {
      if (path === A) await loading;
      return new Response(`picture ${path}`);
    });
    const named = [sw.name([A]), sw.name([A, B])];
    const dropped = sw.drop();
    land();
    await Promise.all([...named, dropped]);
    expect(await sw.faces()).toEqual([]);
    await sw.name([B]);
    expect(await sw.faces()).toEqual([B]);
  });

  it("keeps nothing another open page names after sign-out, though the browser still holds the picture", async () => {
    let signedIn = true;
    const sw = worker((path) => (signedIn ? new Response(`picture ${path}`) : Response.json({ code: "SIGNED_OUT" }, { status: 401 })));
    await sw.name([A]);
    signedIn = false;
    await sw.drop();
    await sw.name([A]);
    expect(await sw.faces()).toEqual([]);
  });

  it("drops the kept pictures when the PC sends the phone to pairing", async () => {
    let serve = build("AAAA");
    const sw = worker((path) => (path === A ? new Response("picture") : serve(path)));
    await sw.install();
    await sw.saved();
    await sw.name([A]);
    expect(await sw.faces()).toEqual([A]);
    serve = () => Response.redirect(`${ORIGIN}/pair`, 302);
    await sw.navigate("/").settled();
    expect(await sw.faces()).toEqual([]);
  });
});
