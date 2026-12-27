// A private address for one local page: a foreground `tailscale serve`, whose route Tailscale drops with the program. Never --bg, which outlives a restart.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:net";

import { z } from "zod";

import { ANSWER_MS } from "./live-sync/links.ts";
import { execText, type ExecText } from "./remote-access.ts";
import { tailnetDevices, tailscaleCommands, tailscaleStatusSchema } from "./tailscale-setup.ts";

const servedSchema = z.object({
  TCP: z.record(z.string(), z.unknown()).nullish(),
  Web: z.record(z.string(), z.object({ Handlers: z.record(z.string(), z.object({ Proxy: z.string().optional() })).nullish() })).nullish(),
  AllowFunnel: z.record(z.string(), z.boolean()).nullish(),
});
const serveSchema = servedSchema.extend({ Foreground: z.record(z.string(), servedSchema).nullish() });

export interface PageRoute {
  host: string;
  port: number;
  /** Who this PC belongs to in Tailscale, as Serve names a caller. */
  login: string;
  /** The route is there, leads to the gate alone and stays off the internet. */
  holds(): Promise<boolean>;
  close(): void;
  ended: Promise<void>;
}

// Windows ends a child with its parent, however that dies. Elsewhere the shell waits on the parent's pipe and ends it, the hard way when it stays.
const GUARD = 'exec 3<&0; "$@" & p=$!; { read -r _ <&3; kill $p; sleep 2; kill -9 $p; } >/dev/null & w=$!; wait $p; kill $w';

export function startServe(command: string, args: string[]): ChildProcess {
  return process.platform === "win32"
    ? spawn(command, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true })
    : spawn("/bin/sh", ["-c", GUARD, "sh", command, ...args], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
}

/** A page keeps its port, and with it its logins and open tabs. Below every system's own range, and none that browsers block. */
const usualPort = (page: string) => 20_000 + createHash("sha256").update(page).digest().readUInt32BE() % 12_000;

async function freePort(taken: ReadonlySet<number>, usual: number): Promise<number> {
  for (let wanted = usual; ; wanted = 0) {
    const port = await new Promise<number>((resolve, reject) => {
      const probe = createServer().on("error", (error) => wanted ? resolve(0) : reject(error)).listen(wanted, () => {
        const address = probe.address();
        probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
      });
    });
    if (port && !taken.has(port)) return port;
  }
}

/** This PC in its Tailscale network, and which of the owner's other devices are there. */
export async function tailnet(exec: ExecText = execText) {
  for (const command of tailscaleCommands(process.platform)) {
    const status = await exec(command, ["status", "--json"]).then((text) => tailscaleStatusSchema.parse(JSON.parse(text)), () => null);
    if (!status) continue;
    const found = tailnetDevices(status);
    // All tagged devices share one name, so a tagged PC has no owner a caller could be.
    const account = status.Self?.Tags?.length || found.account === "tagged-devices" ? undefined : found.account;
    return { command, host: status.Self?.DNSName?.replace(/\.$/, "").toLowerCase(), ...found, account };
  }
  return null;
}

/** An address for `page`, served by `gate`. Throws when this PC has no private one to give. */
export async function servePage(gate: number, page: string, exec: ExecText = execText, start: typeof startServe = startServe): Promise<PageRoute> {
  const net = await tailnet(exec);
  if (net?.backendState !== "Running" || !net.host || !net.account || net.https === false) throw new Error("no private Tailscale address");
  const { command, host, account: login } = net;
  const served = async () => {
    const { Foreground, ...kept } = serveSchema.parse(JSON.parse((await exec(command, ["serve", "status", "--json"])).trim() || "{}"));
    return [kept, ...Object.values(Foreground ?? {})];
  };
  const names = (await served()).flatMap(({ TCP, Web, AllowFunnel }) => Object.keys({ ...TCP, ...Web, ...AllowFunnel }));
  const port = await freePort(new Set(names.map((name) => Number(name.split(":").pop()))), usualPort(page));
  const proxy = `http://127.0.0.1:${gate}`;
  const child = start(command, ["serve", `--https=${port}`, proxy]);
  const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()).once("error", () => resolve()));
  const close = () => {
    // The guard goes last, so its end means the route's.
    if (child.stdin) child.stdin.destroy();
    else child.kill();
  };
  const holds = async () => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return false;
    const at = `${host}:${port}`;
    const all = await served().catch(() => []);
    const routes = all.flatMap(({ Web }) => Web?.[at] ? [Object.entries(Web[at].Handlers ?? {}).map(([path, to]) => `${path} ${to.Proxy}`).join()] : []);
    return routes.join() === `/ ${proxy}` && !all.some(({ AllowFunnel }) => AllowFunnel?.[at]);
  };
  // It says its first word once the route stands, or that Serve is off in this network.
  const silent = setTimeout(close, ANSWER_MS);
  await Promise.race([ended, new Promise((resolve) => child.stdout?.once("data", resolve))]);
  clearTimeout(silent);
  child.stdout?.resume();
  if (!await holds()) {
    close();
    throw new Error("the private address did not come up");
  }
  return { host, port, login, holds, close, ended };
}
