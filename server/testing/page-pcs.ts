// Two PCs of one owner as real servers, each with a stand-in for Tailscale, and a bot on the first that links the pages it runs.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { z } from "zod";

import { spawnTestNode } from "./harness-auth.ts";
import { createFixtureHome, testHome } from "./test-home.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
export const THREAD = "harbor-thread";
export const OLD_KEY = "1".repeat(64);
export const hostOf = (id: string) => `${id}.tail1234.ts.net`;

export interface Pc { id: string; child: ChildProcess; port: number; token: string; dataDir: string; tailscale: string }
export interface Reply { status: number; headers: IncomingHttpHeaders; body: string }

export async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = z.object({ port: z.number() }).parse(probe.address());
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

export const call = (port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string | Buffer) =>
  new Promise<Reply>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });

export const ask = (pc: Pc, method: string, path: string, body?: object, headers: Record<string, string> = {}) =>
  call(pc.port, method, path, { authorization: `Bearer ${pc.token}`, "content-type": "application/json", ...headers }, body && JSON.stringify(body));

export const listens = (port: number) => new Promise<boolean>((resolve) => {
  const socket = connect(port, "127.0.0.1", () => { socket.destroy(); resolve(true); }).on("error", () => resolve(false));
});

/** What the stand-in serves now, by the port its route is on. */
export const routes = (pc: Pc) => readdirSync(pc.tailscale).filter((name) => name.startsWith("route-")).map((name) => ({
  pid: Number(name.slice(6)), port: Number(Object.keys(z.object({ TCP: z.record(z.string(), z.unknown()) }).parse(JSON.parse(readFileSync(join(pc.tailscale, name), "utf8"))).TCP)[0]),
}));

export async function startPage(name: string, children: ChildProcess[], port = 0): Promise<{ child: ChildProcess; port: number }> {
  const child = spawn(process.execPath, [join(root, "server/testing/local-page.mjs"), name, String(port)], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  children.push(child);
  return { child, port: await new Promise<number>((resolve) => child.stdout.once("data", (chunk: Buffer) => resolve(Number(chunk)))) };
}

interface Line { id: string; text: string; [key: string]: unknown }

/** `lines` stand in the first PC's chat, `own` and `guests` in a group of the owner's and in a shared one. */
export async function twoPcs(lines: Line[], group: Line[], { children, dirs, ui, app = root }: { children: ChildProcess[]; dirs: string[]; ui?: string; app?: string }) {
  const sync = realpathSync(mkdtempSync(join(testHome(), "pages-sync-")));
  dirs.push(sync);
  const ports: Record<string, number> = { studio: await freePort(), desk: await freePort() };

  /** `before`: the same PC started again, with all it had. */
  async function start(id: "studio" | "desk", from = app, before?: Pc): Promise<Pc> {
    const home = before ? join(before.dataDir, "..") : createFixtureHome(`pages-${id}-`);
    if (!before) dirs.push(home);
    const tailscale = join(home, "tailscale");
    for (const name of ["data", "ui", "tailscale"]) mkdirSync(join(home, name), { recursive: true });
    writeFileSync(join(home, "ui/index.html"), "<h1>shell</h1>");
    writeFileSync(join(home, "data/config.json"), JSON.stringify({ instances: { ghost: { driver: "not-a-real-driver", displayName: "Ghost" } } }));
    writeFileSync(join(home, "data/profile-sync.json"), JSON.stringify({ workspaceId: "ws-test", deviceId: id, folder: sync, syncChats: true }));
    writeFileSync(join(home, "data/remote-key.json"), JSON.stringify({ key: OLD_KEY }));
    writeFileSync(join(tailscale, "status.json"), JSON.stringify({
      BackendState: "Running", Self: { DNSName: `${hostOf(id)}.`, UserID: 7, CapMap: { https: null } }, User: { 7: { LoginName: "owner@example.invalid" } },
      Peer: { a: { DNSName: "phone.tail1234.ts.net.", UserID: 7, OS: "iOS", Online: true } },
    }));
    writeFileSync(join(tailscale, "serve.json"), JSON.stringify({ TCP: { 443: { HTTPS: true } }, Web: { [`${hostOf(id)}:443`]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${ports[id]}` } } } } }));
    if (id === "studio") {
      writeFileSync(join(home, "data/bots.json"), JSON.stringify([{
        id: "harbor", threadId: THREAD, name: "Harbor", title: "", description: "", notifications: false, color: "purple", unread: false,
        modelSelection: { instanceId: "ghost", model: "ghost" }, resumeCursors: {}, computer: "off",
      }]));
      const rows = (all: Line[]) => JSON.stringify(all.map((line, at) => ({ role: "bot", kind: "text", at: at + 1, ...line })));
      writeFileSync(join(home, `data/messages-${THREAD}.json`), rows(lines));
      writeFileSync(join(home, "data/groups.json"), JSON.stringify(["own", "guests"].map((name) => ({
        id: `g-${name}`, threadId: `${name}-thread`, name, memberIds: ["harbor"], unread: false, createdAt: 1, updatedAt: 1,
        tasks: [{ threadId: `${name}-thread`, title: name, createdAt: 1 }], ...(name === "guests" && { hosted: { roomId: "r1" } }),
      }))));
      for (const name of ["own", "guests"]) writeFileSync(join(home, `data/messages-${name}-thread.json`), rows(group));
    }
    const setup = join(home, "network.mjs");
    writeFileSync(setup, `
      import childProcess from "node:child_process";
      import fs from "node:fs";
      import http from "node:http";
      import https from "node:https";
      import { syncBuiltinESMExports } from "node:module";
      import { promisify } from "node:util";
      const ports = ${JSON.stringify(ports)};
      const asked = new URL("asked", import.meta.url);
      fs.writeFileSync(asked, "");
      https.request = ({ ca, lookup, servername, agent, ...options }, onResponse) => (fs.appendFileSync(asked, options.path.split("?")[0] + "\\n"),
        http.request({ ...options, hostname: "127.0.0.1", port: ports[options.hostname.split(".")[0]], agent: false, headers: { ...options.headers, host: options.hostname } }, onResponse));
      // While a file "cut" stands there, nothing new reaches another PC; what is open stays.
      const send = https.request;
      https.request = (...all) => fs.existsSync(new URL("cut", import.meta.url)) ? send(...all).destroy(new Error("cut off")) : send(...all);
      // The real Tailscale is never run: whatever names it gets the stand-in, and a way nobody thought of throws.
      const standIn = ${JSON.stringify(join(root, "server/testing/tailscale-stand-in.mjs"))};
      const env = { ...process.env, TAILSCALE_STAND_IN: ${JSON.stringify(tailscale)} };
      for (const name of ["spawn", "execFile"]) {
        const real = childProcess[name];
        childProcess[name] = Object.assign((file, args, options, ...rest) => /tailscale/i.test(file) ? real(process.execPath, [standIn, ...args], { ...options, env }, ...rest) : real(file, args, options, ...rest), { [promisify.custom]: real[promisify.custom] });
      }
      for (const name of ["exec", "execSync", "execFileSync", "spawnSync"]) {
        const real = childProcess[name];
        childProcess[name] = Object.assign((file, ...rest) => { if (/tailscale/i.test(file)) throw new Error("the real Tailscale"); return real(file, ...rest); }, { [promisify.custom]: real[promisify.custom] });
      }
      syncBuiltinESMExports();
      const fetch = globalThis.fetch;
      globalThis.fetch = async (input, options) => {
        const url = new URL(String(input?.url ?? input));
        if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "token", expires_in: 3600 });
        const pc = url.hostname.endsWith(".ts.net") && ports[url.hostname.split(".")[0]];
        if (pc) return fetch("http://127.0.0.1:" + pc + url.pathname, { method: options?.method, signal: options?.signal });
        if (url.protocol === "https:") return new Response(null, { status: 503 });
        return fetch(input, options);
      };
    `);
    const child = spawnTestNode(process.execPath, ["--import", pathToFileURL(setup).href, join(from, "server/index.ts")], {
      cwd: from,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, OMB_DATA_DIR: join(home, "data"),
        OMB_STATIC_DIR: ui ?? join(home, "ui"), OMB_PORT: String(ports[id]), OMB_WEBHOOK_PORT: "0", ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1",
        ORBIT_REMOTE_HOST: hostOf(id), ORBIT_DEVICE_NAME: id === "studio" ? "Studio PC" : "Desk PC", WINK_GOOGLE_CLIENT_ID: "client", WINK_GOOGLE_CLIENT_SECRET: "secret",
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    });
    children.push(child);
    let stderr = "";
    child.stdout!.resume();
    child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
    const token = await new Promise<string>((resolve, reject) => {
      child.on("message", (value) => {
        const message = z.object({ type: z.literal("orbit:api-token"), token: z.string() }).safeParse(value);
        if (message.success) resolve(message.data.token);
      });
      child.once("exit", (code) => {
        if (code) console.error(`${id} exited: ${stderr}`);
        reject(new Error(`app exited: ${stderr}`));
      });
    });
    for (let up = false; !up;) up = await call(ports[id]!, "GET", "/api/health").then(({ status }) => status === 200, () => false);
    return { id, child, port: ports[id]!, token, dataDir: join(home, "data"), tailscale };
  }
  return { ports, start };
}

export const signIn = (pc: Pc) => ask(pc, "PUT", "/api/internal/google-account", { sub: "owner", email: "owner@example.invalid", refreshToken: "refresh" });

/** A phone, a browser or a window of another PC, signed in to `pc` over Tailscale; gives its cookie. */
export async function signInDevice(pc: Pc, agent: string): Promise<string> {
  const headers = { host: hostOf(pc.id), "user-agent": agent };
  const { pathname, search } = new URL(z.object({ url: z.string() }).parse(JSON.parse((await ask(pc, "GET", "/api/remote-link")).body)).url);
  const entered = await call(pc.port, "GET", pathname + search, headers);
  const cookie = entered.headers["set-cookie"]![0]!.split(";")[0]!;
  await call(pc.port, "GET", "/api/bots", { ...headers, cookie });
  return cookie;
}
