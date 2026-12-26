import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, get, type Server } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { servePage, startServe, type PageRoute } from "./page-serve.ts";
import { removeTestData, testHome } from "./testing/test-home.ts";

const STAND_IN = fileURLToPath(new URL("./testing/tailscale-stand-in.mjs", import.meta.url));
const HOST = "studio.tail1234.ts.net";
const others = {
  TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } },
  Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:8799" } } }, [`${HOST}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } },
  AllowFunnel: { [`${HOST}:8443`]: true },
};

let dir = "";
const routes: PageRoute[] = [];
const status = (change: object = {}) => ({
  BackendState: "Running",
  Self: { DNSName: `${HOST}.`, UserID: 7, CapMap: { https: null }, ...change },
  Peer: { a: { DNSName: "phone.tail1234.ts.net.", UserID: 7, OS: "iOS", Online: true }, b: { DNSName: "robin.tail1234.ts.net.", UserID: 8, OS: "windows", Online: true } },
  User: { 7: { LoginName: "owner@example.invalid" }, 8: { LoginName: "robin@example.invalid" } },
});
const put = (name: string, value: object) => writeFileSync(join(dir, name), JSON.stringify(value));
const calls = () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n");

const exec = (_file: string, args: string[]) => new Promise<string>((resolve, reject) => {
  execFile(process.execPath, [STAND_IN, ...args], { env: { ...process.env, TAILSCALE_STAND_IN: dir }, windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(stdout));
});
async function serve(gate: number, page = `localhost:${gate}`): Promise<PageRoute> {
  const route = await servePage(gate, page, exec, (_command, args) => startServe(process.execPath, [STAND_IN, ...args]));
  routes.push(route);
  return route;
}

beforeEach(() => {
  dir = mkdtempSync(join(testHome(), "page-serve-"));
  vi.stubEnv("TAILSCALE_STAND_IN", dir);
  put("status.json", status());
  put("serve.json", others);
});

afterEach(async () => {
  for (const route of routes.splice(0)) { route.close(); await route.ended; }
  vi.unstubAllEnvs();
  removeTestData(dir);
});

it("serves a gate on a free port of its own and takes only that away again", async () => {
  const before = readFileSync(join(dir, "serve.json"), "utf8");
  const gate = createServer((req, res) => void res.end(`${req.headers.host} ${req.headers["tailscale-user-login"]}`));
  await new Promise<void>((resolve) => gate.listen(0, "127.0.0.1", resolve));
  const address = gate.address();
  const route = await serve(typeof address === "object" && address ? address.port : 0);
  expect(route).toMatchObject({ host: HOST, login: "owner@example.invalid" });
  expect([443, 8443]).not.toContain(route.port);
  expect(await route.holds()).toBe(true);
  const body = await new Promise<string>((resolve, reject) => get({ host: "127.0.0.1", port: route.port, headers: { host: `${HOST}:${route.port}` } }, (res) => res.on("data", (chunk: Buffer) => resolve(chunk.toString()))).on("error", reject));
  expect(body).toBe(`${HOST}:${route.port} owner@example.invalid`);
  gate.close();
  route.close();
  await route.ended;
  expect(await route.holds()).toBe(false);
  expect(readFileSync(join(dir, "serve.json"), "utf8")).toBe(before);
  expect(calls().filter((line) => !/status/.test(line))).toEqual([`serve --https=${route.port} http://127.0.0.1:${(address as { port: number }).port}`]);
  expect(calls().join()).not.toMatch(/--bg|funnel|reset|off|=443\b/);
});

it("gives two pages a port each", async () => {
  const [one, two] = [await serve(4001), await serve(4002)];
  expect(one.port).not.toBe(two.port);
  expect([await one.holds(), await two.holds()]).toEqual([true, true]);
});

it("gives a page its own port again, and another one only while that is taken", async () => {
  const again = async () => {
    const route = await serve(4001, "localhost:5173");
    route.close();
    await route.ended;
    return route.port;
  };
  const usual = await again();
  expect([await again(), (await serve(4002, "127.0.0.1:5173")).port === usual]).toEqual([usual, false]);
  put("serve.json", { ...others, TCP: { ...others.TCP, [usual]: { HTTPS: true } } });
  expect(await again()).not.toBe(usual);
  put("serve.json", others);
  const other: Server = createServer();
  await new Promise<void>((resolve) => other.listen(usual, resolve));
  expect(await again()).not.toBe(usual);
  await new Promise((resolve) => other.close(resolve));
  expect(await again()).toBe(usual);
});

it("stops trusting its route once something else stands there or the internet may use it", async () => {
  const route = await serve(4001);
  put("serve.json", { ...others, AllowFunnel: { [`${HOST}:${route.port}`]: true } });
  expect(await route.holds()).toBe(false);
  put("serve.json", { ...others, Web: { [`${HOST}:${route.port}`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9" } } } } });
  expect(await route.holds()).toBe(false);
  put("serve.json", others);
  expect(await route.holds()).toBe(true);
});

it("starts nothing without a private address, and leaves nothing when the route does not come up", async () => {
  for (const change of [{ CapMap: {} }, { DNSName: "" }, { UserID: 9 }]) {
    put("status.json", status(change));
    await expect(serve(4001)).rejects.toThrow();
  }
  // Every tagged device goes by one name, so a tagged PC has no owner to know.
  put("status.json", status({ Tags: ["tag:studio"] }));
  await expect(serve(4001)).rejects.toThrow();
  put("status.json", { ...status(), User: { 7: { LoginName: "tagged-devices" } } });
  await expect(serve(4001)).rejects.toThrow();
  put("status.json", { ...status(), BackendState: "Stopped" });
  await expect(serve(4001)).rejects.toThrow();
  expect(calls().every((line) => line === "status --json")).toBe(true);
  put("status.json", status());
  await expect(servePage(4001, "localhost:4001", exec, () => startServe(process.execPath, ["-e", "console.log('To enable, visit: https://login.tailscale.com/f/serve'); setInterval(() => {}, 1000)"]))).rejects.toThrow();
  await expect(servePage(4001, "localhost:4001", exec, () => startServe(process.execPath, ["-e", "process.exit(1)"]))).rejects.toThrow();
  await expect(servePage(4001, "localhost:4001", exec, () => startServe(join(dir, "no-such-program"), []))).rejects.toThrow();
  expect(readdirSync(dir).filter((name) => name.startsWith("route-"))).toEqual([]);
});

it("ends its wait for a Tailscale that says nothing, and the program with it", async () => {
  let child: ReturnType<typeof startServe> | undefined;
  await expect(servePage(4001, "localhost:4001", exec, () => child = startServe(process.execPath, ["-e", "setInterval(() => {}, 1000)"]))).rejects.toThrow();
  expect(child!.exitCode ?? child!.signalCode).not.toBeNull();
}, 20_000);
