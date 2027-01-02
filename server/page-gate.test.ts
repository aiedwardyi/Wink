import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { fromPage, openPageGate, type PageGate, type PageViewer } from "./page-gate.ts";

const LOGIN = "owner@example.invalid";
const HOST = "studio.tail1234.ts.net:18443";
const ORIGIN = `https://${HOST}`;

interface Reply { status: number; headers: IncomingHttpHeaders; body: string }

let app: Server;
let gate: PageGate;
let gone = vi.fn();
let seen: IncomingMessage[] = [];
let answer: Parameters<typeof createServer>[1];
const sockets: Socket[] = [];

const listen = async (server: Server) => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // SAFETY: The server listens on an IPv4 loopback TCP port.
  return (server.address() as AddressInfo).port;
};

const call = (path: string, headers: OutgoingHttpHeaders = {}, method = "GET", body?: string | Buffer) => new Promise<Reply>((resolve, reject) => {
  const req = request({ host: "127.0.0.1", port: gate.port, path, method, agent: false, headers: { host: HOST, "tailscale-user-login": LOGIN, ...headers } }, (res) => {
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer) => chunks.push(chunk));
    res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    res.on("error", reject);
  });
  req.on("error", reject);
  req.end(body);
});

const viewer = (open = { here: true }): PageViewer => ({ still: () => open.here });
const secret = (url: string) => new URL(url).hash.slice(1);
const redeem = (url: string, headers: OutgoingHttpHeaders = {}) => call("/.wink-open", { origin: ORIGIN, "sec-fetch-site": "same-origin", ...headers }, "POST", secret(url));

/** The cookie of a browser that opened the page. */
async function opened(who = viewer(), to = "/"): Promise<string> {
  const { status, headers } = await redeem(gate.ticket(who, to));
  expect(status).toBe(200);
  return headers["set-cookie"]![0]!.split(";")[0]!;
}

beforeEach(async () => {
  seen = [];
  gone = vi.fn();
  answer = (_req, res) => void res.end("page");
  app = createServer((req, res) => { seen.push(req); answer!(req, res as never); });
  const port = await listen(app);
  gate = await openPageGate({ host: "localhost", port, address: "127.0.0.1" }, gone);
  gate.at({ host: "studio.tail1234.ts.net", port: 18443, login: LOGIN });
});

afterEach(() => {
  for (const socket of sockets.splice(0)) socket.destroy();
  gate.close();
  app.closeAllConnections();
  app.close();
});

it("opens the page at its own address after a ticket that works once", async () => {
  const url = gate.ticket(viewer(), "/board?x=1#top");
  expect(url.startsWith(`${ORIGIN}/.wink-open#`)).toBe(true);
  const door = await call("/.wink-open", { "sec-fetch-site": "cross-site" });
  expect([door.status, door.headers["cache-control"], door.body.includes(secret(url))]).toEqual([200, "no-store", false]);
  const first = await redeem(url);
  expect([first.status, first.body]).toEqual([200, "/board?x=1#top"]);
  expect(first.headers["set-cookie"]![0]).toMatch(/^__Host-wink_page_18443=[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict$/);
  expect((await redeem(url)).status).toBe(404);
  const cookie = first.headers["set-cookie"]![0]!.split(";")[0]!;
  expect((await call("/board?x=1", { cookie })).body).toBe("page");
  expect(seen.map((req) => [req.url, req.headers.host])).toEqual([["/board?x=1", `localhost:${gate.target.port}`]]);
});

it("ends a ticket nobody used after a minute, and with the last one the address", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  try {
    const [cookie, late] = [await opened(), gate.ticket(viewer(), "/")];
    vi.advanceTimersByTime(60_000);
    expect([(await redeem(late)).status, (await call("/", { cookie })).body, gone.mock.calls.length]).toEqual([404, "page", 0]);
    for (const one of gate.viewers()) gate.end(one);
    gate.ticket(viewer(), "/");
    vi.advanceTimersByTime(59_000);
    expect(gone).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(gone).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("gives nothing to anyone but the owner's own browser", async () => {
  const cookie = await opened();
  const url = gate.ticket(viewer(), "/");
  for (const [who, headers] of Object.entries({
    "no ticket": { cookie: "" },
    "another person of the network": { cookie, "tailscale-user-login": "robin@example.invalid" },
    "two names": { cookie, "tailscale-user-login": [LOGIN, "robin@example.invalid"] },
    "a tagged device": { cookie, "tailscale-user-login": [] as string[] },
    "the public internet": { cookie, "tailscale-funnel-request": "?1" },
    "another address": { cookie, host: "studio.tail1234.ts.net" },
    "a rebound name": { cookie, host: "localhost:18443" },
    "another page of this PC": { cookie, "sec-fetch-site": "same-site" },
    "a site": { cookie, "sec-fetch-site": "cross-site" },
    "a site's form": { cookie, origin: "https://evil.example" },
    "Wink's own address": { cookie, origin: "https://studio.tail1234.ts.net" },
    "a worker that would outlive the page": { cookie, "service-worker": "script" },
  })) {
    expect([who, (await call("/", headers)).status]).toEqual([who, 404]);
  }
  for (const headers of [{ "tailscale-user-login": "robin@example.invalid" }, { origin: "https://evil.example" }, { "sec-fetch-site": "same-site" }]) expect((await redeem(url, headers)).status).toBe(404);
  expect(seen).toEqual([]);
  expect((await call("/", { cookie })).body).toBe("page");
});

it("keeps Wink's cookies and names from the page, and the page from setting one", async () => {
  const cookie = await opened();
  answer = (_req, res) => void res.writeHead(200, { "set-cookie": ["a=1; Domain=localhost; Path=/", "orbit_remote=x", "__Host-wink_phone=x; Path=/; Secure", "=__Host-wink_gpair=x", "__Host-wink_page_18443=x"], "clear-site-data": '"cookies"', "alt-svc": "h3", "strict-transport-security": "max-age=9", "cache-control": "public, max-age=99", etag: '"1"' }).end("ok");
  const { headers } = await call("/api", { cookie: `orbit_remote=secret; __Host-wink_phone=secret; ${cookie}; __Host-wink_page_9=secret; other=1; __Host-wink_gpair=secret`, "proxy-authorization": "Basic secret", "x-forwarded-for": "100.64.0.9", "tailscale-user-name": "Owner", origin: ORIGIN, referer: `${ORIGIN}/board`, "content-type": "text/plain" }, "POST", "hi");
  expect(JSON.stringify(seen[0]!.rawHeaders)).not.toMatch(/secret|wink|orbit|tailscale|forwarded|authorization/i);
  expect(seen[0]!.headers.cookie).toBe("other=1");
  expect([seen[0]!.headers.origin, seen[0]!.headers.referer]).toEqual([`http://localhost:${gate.target.port}`, `http://localhost:${gate.target.port}/board`]);
  expect([headers["set-cookie"], headers["clear-site-data"], headers["alt-svc"], headers["strict-transport-security"], headers["cache-control"], headers.etag]).toEqual([["a=1; Path=/"], undefined, undefined, undefined, "private, no-cache", '"1"']);
});

it("knows its browser by the right cookie behind a false one of that name, and keeps it for another tab", async () => {
  const cookie = await opened();
  const both = `${cookie.split("=")[0]}=false; ${cookie}`;
  expect((await call("/", { cookie: both })).body).toBe("page");
  const { headers } = await redeem(gate.ticket(viewer(), "/"), { cookie: both });
  expect(headers["set-cookie"]![0]!.split(";")[0]).toBe(cookie);
});

/** A browser at the page's address: keeps what it is told to and sends all of it. */
function browser(...own: string[]) {
  const jar = new Map(own.map((pair) => [pair.split("=")[0]!, pair]));
  const cookie = () => [...jar.values()].join("; ");
  return {
    cookie,
    async go(path: string, headers: OutgoingHttpHeaders = {}, method = "GET", body?: string) {
      const reply = await call(path, { cookie: cookie(), ...headers }, method, body);
      for (const pair of reply.headers["set-cookie"] ?? []) jar.set(pair.split("=")[0]!, pair.split(";")[0]!);
      return reply;
    },
  };
}

it("keeps a person signed in to a page: after a reload, in a second tab, on its socket, and for a script that sends its cookie back", async () => {
  const known = (req: IncomingMessage) => /(?:^|; )session=owner(?:;|$)/.test(req.headers.cookie ?? "");
  answer = (req, res) => {
    if (req.url === "/login") return void res.writeHead(303, { location: "/", "set-cookie": ["session=owner; Path=/; HttpOnly; SameSite=Lax", "_xsrf=t1; Path=/"] }).end();
    if (req.method === "POST") return void res.writeHead(known(req) && req.headers["x-xsrftoken"] === /_xsrf=(\w+)/.exec(req.headers.cookie ?? "")?.[1] ? 200 : 403).end();
    res.end(known(req) ? "signed in" : "sign in");
  };
  app.on("upgrade", (req: IncomingMessage, socket: Socket) => {
    seen.push(req);
    sockets.push(socket);
    socket.on("error", () => {});
    socket.end(known(req) ? "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSet-Cookie: a=1; Domain=localhost\r\nSet-Cookie: b=2\r\nSet-Cookie: orbit_remote=x\r\n\r\n" : "HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  const person = browser("orbit_remote=secret", "__Host-wink_phone=secret", await opened());
  expect((await person.go("/")).body).toBe("sign in");
  expect((await person.go("/login", { "content-type": "application/x-www-form-urlencoded" }, "POST", "password=x")).status).toBe(303);
  expect([(await person.go("/")).body, (await person.go("/other")).body]).toEqual(["signed in", "signed in"]);
  expect((await person.go("/save", { "x-xsrftoken": "t1" }, "POST", "x")).status).toBe(200);
  const live = upgrade({ cookie: person.cookie() });
  await vi.waitFor(() => expect(live.text()).toMatch(/^HTTP\/1.1 101 /));
  expect(live.text().match(/set-cookie: .*/gi)).toEqual(["set-cookie: a=1", "set-cookie: b=2"]);
  expect(JSON.stringify(seen.map((req) => req.rawHeaders))).not.toMatch(/secret|wink|orbit/);
});

it("lets a page ask for a name and password in the browser's own box, and take a token from its script", async () => {
  const cookie = await opened();
  answer = (req, res) => void (req.headers.authorization ? res.end(req.headers.authorization) : res.writeHead(401, { "www-authenticate": 'Basic realm="Board"' }).end());
  const asked = await call("/", { cookie });
  expect([asked.status, asked.headers["www-authenticate"]]).toEqual([401, 'Basic realm="Board"']);
  for (const authorization of ["Basic b3duZXI6eA==", "Bearer t1"]) expect((await call("/", { cookie, authorization })).body).toBe(authorization);
  app.on("upgrade", (req: IncomingMessage, socket: Socket) => {
    seen.push(req);
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  upgrade({ cookie, authorization: "Basic b3duZXI6eA==" });
  await vi.waitFor(() => expect(seen).toHaveLength(4));
  expect(seen[3]!.headers.authorization).toBe("Basic b3duZXI6eA==");
});

it("follows a redirect inside the page and none that leads out of it", async () => {
  const cookie = await opened();
  const to = async (location: string) => {
    answer = (_req, res) => void res.writeHead(302, { location }).end();
    const { status, headers } = await call("/a/b", { cookie });
    return status === 302 ? headers.location : status;
  };
  expect(await to("/login?x=1#y")).toBe(`${ORIGIN}/login?x=1#y`);
  expect(await to("next")).toBe(`${ORIGIN}/a/next`);
  expect(await to(`http://127.0.0.1:${gate.target.port}/in`)).toBe(`${ORIGIN}/in`);
  for (const out of ["https://evil.example/", "//evil.example/", "http://localhost:1/", "https://studio.tail1234.ts.net/"]) expect(await to(out)).toBe(404);
});

it("streams an upload and an answer as they come", async () => {
  const cookie = await opened();
  answer = (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.flushHeaders();
    req.on("data", (chunk: Buffer) => res.write(`${chunk.length};`));
    req.on("end", () => res.end("done"));
  };
  const parts: string[] = [];
  const req = request({ host: "127.0.0.1", port: gate.port, path: "/up", method: "POST", agent: false, headers: { host: HOST, "tailscale-user-login": LOGIN, cookie } });
  const reply = new Promise<void>((resolve, reject) => req.on("error", reject).on("response", (res) => res.on("data", (chunk: Buffer) => parts.push(chunk.toString())).on("end", resolve)));
  req.write("abc");
  await vi.waitFor(() => expect(parts.join("")).toBe("3;"));
  req.end(Buffer.alloc(2_000_000));
  await reply;
  const sizes = parts.join("").slice(0, -4).split(";").map(Number);
  expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(2_000_003);
});

function upgrade(headers: Record<string, string>, first = ""): { socket: Socket; text(): string } {
  let text = "";
  const socket = connect(gate.port, "127.0.0.1", () => {
    const all = { host: HOST, "tailscale-user-login": LOGIN, origin: ORIGIN, connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": "a2V5", ...headers };
    socket.write(`GET /live HTTP/1.1\r\n${Object.entries(all).map(([name, value]) => `${name}: ${value}\r\n`).join("")}\r\n${first}`);
  });
  sockets.push(socket);
  socket.on("data", (chunk: Buffer) => { text += chunk.toString(); }).on("error", () => {});
  return { socket, text: () => text };
}

it("carries a socket both ways, its first bytes too, and only from the page itself", async () => {
  const cookie = await opened();
  app.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    seen.push(req);
    sockets.push(socket);
    socket.on("error", () => {});
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSet-Cookie: a=1\r\n\r\nhello ");
    if (head.length) socket.write(head);
    socket.on("data", (chunk: Buffer) => socket.write(chunk));
  });
  const live = upgrade({ cookie: `orbit_remote=secret; ${cookie}` }, "early ");
  await vi.waitFor(() => expect(live.text()).toContain("hello early "));
  live.socket.write("late");
  await vi.waitFor(() => expect(live.text()).toMatch(/late$/));
  expect(live.text()).toContain("set-cookie: a=1");
  expect([JSON.stringify(seen[0]!.rawHeaders).includes("secret"), seen[0]!.headers.origin]).toEqual([false, `http://localhost:${gate.target.port}`]);
  const strangers: Array<Record<string, string>> = [{ cookie: "" }, { cookie, origin: "https://studio.tail1234.ts.net" }, { cookie, origin: "" }, { cookie, "tailscale-user-login": "robin@example.invalid" }];
  for (const headers of strangers) {
    const refused = upgrade(headers);
    await vi.waitFor(() => expect(refused.text()).toContain("404"));
  }
  expect(seen).toHaveLength(1);
});

it("ends a viewer at once, with what it has open, and leaves the other one", async () => {
  const open = { here: true };
  const one = viewer(open);
  const [first, second] = [await opened(one), await opened()];
  answer = (_req, res) => { res.writeHead(200); res.write("start"); };
  const cut = call("/stream", { cookie: first });
  const failed = expect(cut).rejects.toThrow();
  await vi.waitFor(() => expect(seen).toHaveLength(1));
  gate.end(one);
  await failed;
  answer = (_req, res) => void res.end("page");
  expect((await call("/", { cookie: first })).status).toBe(404);
  expect((await call("/", { cookie: second })).body).toBe("page");
  expect(gate.viewers()).toHaveLength(1);
});

it("survives a viewer ending while the page's answer is on its way", async () => {
  const one = viewer();
  const cookie = await opened(one);
  let reply: () => void = () => {};
  answer = (_req, res) => { reply = () => void res.end("late"); };
  const failed = expect(call("/slow", { cookie })).rejects.toThrow();
  await vi.waitFor(() => expect(seen).toHaveLength(1));
  // The answer waits to be read when the viewer goes, before the browser's socket has closed.
  await new Promise<void>((resolve) => setTimeout(() => { reply(); gate.end(one); resolve(); }));
  await failed;

  const two = viewer();
  const again = await opened(two);
  const far: Socket[] = [];
  app.on("upgrade", (_req: IncomingMessage, socket: Socket) => {
    far.push(socket);
    sockets.push(socket);
    socket.on("error", () => {}).on("end", () => socket.destroy()).resume();
  });
  upgrade({ cookie: again });
  await vi.waitFor(() => expect(far).toHaveLength(1));
  await new Promise<void>((resolve) => setTimeout(() => {
    far[0]!.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    gate.end(two);
    resolve();
  }));
  await vi.waitFor(() => expect(far[0]!.destroyed).toBe(true));
});

it("refuses a viewer who may no longer look, before and after the ticket", async () => {
  const open = { here: true };
  const cookie = await opened(viewer(open));
  const url = gate.ticket(viewer(open), "/");
  open.here = false;
  expect((await call("/", { cookie })).status).toBe(404);
  expect((await redeem(url)).status).toBe(404);
  expect(gate.viewers()).toEqual([]);
});

it("says that the page's program is gone when nothing answers", async () => {
  const cookie = await opened();
  app.close();
  app.closeAllConnections();
  expect((await call("/", { cookie })).status).toBe(404);
  await vi.waitFor(() => expect(gone).toHaveBeenCalledOnce());
});

it("names itself as Wink's to this PC only", async () => {
  const cookie = await opened();
  expect((await call("/api/health", { host: `127.0.0.1:${gate.port}` })).body).toBe('{"app":"openmausbot"}');
  expect((await call("/api/health", { cookie })).body).toBe("page");
});

it("tells a page's own calls into Wink from Wink's", () => {
  expect(fromPage({ "sec-fetch-site": "same-site", "sec-fetch-dest": "empty" }, "/api/bots")).toBe(true);
  expect(fromPage({ "sec-fetch-site": "same-site", "sec-fetch-dest": "iframe" }, "/")).toBe(true);
  expect(fromPage({ "sec-fetch-site": "same-site", "sec-fetch-dest": "document" }, "/api/bots")).toBe(true);
  expect(fromPage({ "sec-fetch-site": "same-site", "sec-fetch-dest": "document" }, "/")).toBe(false);
  expect(fromPage({ "sec-fetch-site": "same-site", "sec-fetch-dest": "empty" }, "/api/health")).toBe(false);
  expect(fromPage({ "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" }, "/api/bots")).toBe(false);
  expect(fromPage({}, "/api/bots")).toBe(false);
});
