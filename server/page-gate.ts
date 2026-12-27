// Stands between a page's private address and its program: only the owner's own browser gets through, and no cookie or key of Wink goes with it.
import { createHash, randomBytes } from "node:crypto";
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream";

import { sendMissing } from "./linked-files.ts";
import { readTextBody } from "./live-sync/feed.ts";
import { isWinkCookie, WINK_COOKIES } from "./wink-cookies.ts";

/** Someone who may see the page until `still` says no. */
export interface PageViewer {
  still(): boolean;
  /** the other PC that asked for it, and the device there */
  from?: string;
  by?: string;
}

export interface PageTarget {
  /** as the link has it */
  host: string;
  port: number;
  /** the loopback address its program listens on */
  address: string;
}

export interface PageGate {
  target: PageTarget;
  port: number;
  /** Where Tailscale serves this gate, and to whom. */
  at(place: { host: string; port: number; login: string }): void;
  /** The address that lets `viewer` in once and goes on to `to`. */
  ticket(viewer: PageViewer, to: string): string;
  viewers(): PageViewer[];
  end(viewer: PageViewer): void;
  close(): void;
}

const OPEN = "/.wink-open";
const OPEN_SCRIPT = `const body=location.hash.slice(1);history.replaceState(null,"","${OPEN}");fetch("${OPEN}",{method:"POST",body}).then(r=>r.ok?r.text():"/",()=>"/").then(to=>location.replace(location.origin+to))`;
const OPEN_POLICY = `default-src 'none'; script-src 'sha256-${createHash("sha256").update(OPEN_SCRIPT).digest("base64")}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
const TICKET_BYTES = 256;
const TICKET_MS = 60_000;

const NOT_UP = /^(?:cookie|expect|forwarded|via|x-real-ip|connection|keep-alive|te|trailer|upgrade|(?:proxy|tailscale|x-forwarded)-.*)$/;
const NOT_DOWN = /^(?:set-cookie2?|clear-site-data|alt-svc|strict-transport-security|connection|keep-alive|trailer|upgrade|proxy-.*)$/;
const without = (headers: IncomingHttpHeaders, dropped: RegExp): OutgoingHttpHeaders => Object.fromEntries(Object.entries(headers).filter(([name]) => !dropped.test(name)));
/** The page's own cookies pass, for the address the browser is at; "localhost" as their domain would lose them. */
const down = (headers: IncomingHttpHeaders): OutgoingHttpHeaders => {
  const cookies = headers["set-cookie"]?.filter((cookie) => !isWinkCookie(cookie)).map((cookie) => cookie.replace(/;\s*domain\s*(?:=[^;]*)?(?=;|$)/gi, ""));
  return { ...without(headers, NOT_DOWN), ...(cookies?.length && { "set-cookie": cookies }) };
};

/** A local page's address shares its hostname with Wink's, so what its scripts ask of Wink carries Wink's cookie. */
export const fromPage = (headers: IncomingHttpHeaders, path: string): boolean =>
  headers["sec-fetch-site"] === "same-site" && path !== "/api/health" && (headers["sec-fetch-dest"] !== "document" || path.startsWith("/api/"));

/** `gone` hears that nothing answers for the page any more, or that nobody came for it. */
export async function openPageGate(target: PageTarget, gone: () => void): Promise<PageGate> {
  const local = `${target.host}:${target.port}`;
  let place = { host: "", port: 0, login: "" };
  const tickets = new Map<string, { viewer: PageViewer; to: string }>();
  const sessions = new Map<string, PageViewer>();
  const open = new Map<PageViewer, Set<{ destroy(): void }>>();

  const viewers = () => [...new Set([...sessions.values(), ...open.keys(), ...[...tickets.values()].map(({ viewer }) => viewer)])];
  const self = () => `${place.host}:${place.port}`;
  const end = (viewer: PageViewer) => {
    for (const [key, ticket] of tickets) if (ticket.viewer === viewer) tickets.delete(key);
    for (const [key, held] of sessions) if (held === viewer) sessions.delete(key);
    const live = open.get(viewer);
    open.delete(viewer);
    for (const one of live ?? []) one.destroy();
  };
  const still = (viewer: PageViewer | undefined) => {
    if (viewer && !viewer.still()) end(viewer);
    return viewer?.still() ? viewer : undefined;
  };
  const session = (req: IncomingMessage) => [...(req.headers.cookie ?? "").matchAll(new RegExp(`(?:^|;\\s*)${WINK_COOKIES.page}${place.port}=([\\w-]+)`, "g"))].map(([, id]) => id!).find((id) => sessions.has(id)) ?? "";
  const hold = (viewer: PageViewer, one: Duplex | ServerResponse) => {
    const live = open.get(viewer) ?? new Set();
    open.set(viewer, live.add(one));
    one.once("close", () => {
      live.delete(one);
      if (!live.size && open.get(viewer) === live) open.delete(viewer);
    });
  };

  /** Serve sets the name itself and drops one a caller sends, so exactly one can be there. */
  const owner = ({ headersDistinct: all }: IncomingMessage) => place.port > 0 && all.host?.join() === self() && all["tailscale-user-login"]?.length === 1
    && all["tailscale-user-login"][0] === place.login && !all["tailscale-funnel-request"];
  const ownCall = ({ headers }: IncomingMessage) => {
    const site = headers["sec-fetch-site"];
    // A page that sends no referrer posts to itself as "null".
    return [undefined, "none", "same-origin"].includes(site as string | undefined) && (headers.origin === undefined || headers.origin === `https://${self()}` || (headers.origin === "null" && site === "same-origin"));
  };

  const up = (req: IncomingMessage, headers: OutgoingHttpHeaders = {}) => {
    const cookie = req.headers.cookie?.split(";").filter((pair) => !isWinkCookie(pair)).join(";").trim();
    const sent = { ...without(req.headers, NOT_UP), ...(cookie && { cookie }), ...headers, host: local };
    for (const name of ["origin", "referer"]) if (req.headers[name]) Object.assign(sent, { [name]: String(req.headers[name]).replace(`https://${self()}`, `http://${local}`) });
    return request({ host: target.address, port: target.port, method: req.method, path: req.url, headers: sent, agent: false, setHost: false });
  };
  const inside = (location: string, from: string) => {
    const to = URL.parse(location, `http://${local}${from}`);
    const own = to && (to.host === self() || (to.protocol === "http:" && /^(?:localhost|127\.0\.0\.1|\[::1\])$/.test(to.hostname) && Number(to.port || 80) === target.port));
    return own ? `https://${self()}${to.pathname}${to.search}${to.hash}` : null;
  };

  async function enter(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "content-security-policy": OPEN_POLICY });
      return void res.end(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><style>:root{color-scheme:light dark}</style><script>${OPEN_SCRIPT}</script>`);
    }
    const key = req.method === "POST" && ownCall(req) ? await readTextBody(req, TICKET_BYTES) ?? "" : "";
    const ticket = tickets.get(key);
    if (!ticket || !still(ticket.viewer)) return sendMissing(res);
    tickets.delete(key);
    // Another tab of this browser keeps its cookie, and goes by the newest line it was opened from.
    const id = sessions.has(session(req)) ? session(req) : randomBytes(32).toString("base64url");
    sessions.set(id, ticket.viewer);
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "set-cookie": `${WINK_COOKIES.page}${place.port}=${id}; Path=/; HttpOnly; Secure; SameSite=Strict` });
    res.end(ticket.to);
  }

  function pass(req: IncomingMessage, res: ServerResponse): void {
    const viewer = ownCall(req) && !req.headers["service-worker"] && req.url?.startsWith("/") ? still(sessions.get(session(req))) : undefined;
    if (!viewer) return sendMissing(res);
    hold(viewer, res);
    const out = up(req);
    out.on("response", (answer) => {
      if (res.destroyed) return void answer.destroy();
      const headers = down(answer.headers);
      if (answer.headers.location !== undefined) {
        const to = inside(answer.headers.location, req.url!);
        if (!to) return void (answer.destroy(), sendMissing(res));
        headers.location = to;
      }
      headers["cache-control"] = /no-store/i.test(answer.headers["cache-control"] ?? "") ? "no-store" : "private, no-cache";
      res.writeHead(answer.statusCode ?? 502, headers);
      res.flushHeaders();
      pipeline(answer, res, () => {});
    });
    out.on("error", (error) => {
      if ("code" in error && error.code === "ECONNREFUSED") res.once("close", gone);
      if (!res.headersSent && !res.destroyed) sendMissing(res);
    });
    res.once("close", () => out.destroy());
    req.pipe(out);
  }

  const server = createServer({ requestTimeout: 0 }, (req, res) => {
    if (req.url === "/api/health" && /^(?:127\.0\.0\.1|localhost|\[::1\]):/.test(req.headers.host ?? "")) return void res.end('{"app":"openmausbot"}');
    if (!owner(req)) return sendMissing(res);
    if (req.url === OPEN) return void enter(req, res);
    pass(req, res);
  });
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => {});
    const refuse = () => void socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    const viewer = owner(req) && ownCall(req) && req.headers.origin === `https://${self()}` && req.url?.startsWith("/") ? still(sessions.get(session(req))) : undefined;
    if (!viewer) return refuse();
    hold(viewer, socket);
    const out = up(req, { connection: "Upgrade", upgrade: req.headers.upgrade });
    out.on("upgrade", (answer, far, first) => {
      if (socket.destroyed) return void far.destroy();
      const headers = { ...down(answer.headers), connection: "Upgrade", upgrade: answer.headers.upgrade };
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(headers).flatMap(([name, value]) => [value].flat().map((one) => `${name}: ${one}\r\n`)).join("")}\r\n`);
      if (first.length) socket.write(first);
      if (head.length) far.write(head);
      far.on("error", () => {}).once("close", () => socket.destroy());
      socket.once("close", () => far.destroy());
      far.pipe(socket).pipe(far);
    });
    out.on("response", (answer) => { answer.destroy(); refuse(); });
    out.on("error", refuse);
    socket.once("close", () => out.destroy());
    out.end();
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    target,
    port: typeof address === "object" && address ? address.port : 0,
    at: (next) => { place = next; },
    ticket(viewer, to) {
      const key = randomBytes(32).toString("base64url");
      tickets.set(key, { viewer, to });
      setTimeout(() => { if (tickets.delete(key) && !viewers().length) gone(); }, TICKET_MS).unref();
      return `https://${self()}${OPEN}#${key}`;
    },
    viewers,
    end,
    close() {
      for (const viewer of [...open.keys()]) end(viewer);
      server.close();
      server.closeAllConnections();
    },
  };
}
