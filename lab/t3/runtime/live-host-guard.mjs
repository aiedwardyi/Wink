import cp from "node:child_process";
import datagrams from "node:dgram";
import dns from "node:dns";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import os from "node:os";
import { dirname, join } from "node:path";
import { isMainThread } from "node:worker_threads";

import { checkBinary, checkHome, isLiveRoot } from "./live-host.mjs";

const { HOME: home, TRIAL_PORT: port, TRIAL_CODEX: binary } = process.env;
const root = dirname(home);
const tools = join(root, "tools");
if (!process.permission || process.permission.has("fs.write", root) ||
    process.permission.has("fs.read", root) || process.permission.has("fs.write", tools) ||
    !isLiveRoot(root) || home !== join(root, "home") || process.cwd() !== join(home, "work") ||
    process.env.CODEX_HOME !== join(home, "codex") || process.env.CODEX_SQLITE_HOME !== join(home, "codex", "state")) {
  throw new Error("Missing live trial boundary");
}

const audit = kind => fs.appendFileSync(join(home, "isolation.log"), kind + "\n");
function deny(kind) {
  audit("blocked " + kind);
  throw Object.assign(new Error("Trial blocked " + kind), { code: "EACCES" });
}
const block = kind => () => deny(kind);

os.networkInterfaces = () => ({});
os.hostname = () => "trial";
os.userInfo = () => ({ username: "trial", homedir: home, uid: -1, gid: -1, shell: null });
net.Socket.prototype.connect = block("connect");
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  const { port: requested, host } = typeof args[0] === "object" ? args[0] : { port: args[0], host: args[1] };
  if (host !== "127.0.0.1" || String(requested) !== port) deny("listen");
  audit("listen " + host + " " + port);
  return listen.apply(this, args);
};
globalThis.fetch = async () => deny("fetch");
datagrams.createSocket = block("datagram");
datagrams.Socket = new Proxy(datagrams.Socket, { construct: block("datagram"), apply: block("datagram") });
for (const api of [dns, dns.promises]) {
  api.Resolver = new Proxy(api.Resolver, { construct: block("dns"), apply: block("dns") });
  for (const key of Object.keys(api)) {
    if (!/^(lookup|resolve|reverse)/.test(key)) continue;
    const lookup = api[key];
    api[key] = (name, ...args) => {
      if (key === "lookup" && name === "127.0.0.1") return lookup(name, ...args);
      deny("dns");
    };
  }
}

// The pinned runtime forbids fsync under --permission, as in guard.cjs.
const temporary = new Set();
const open = fs.open;
fs.open = function (file, ...args) {
  const callback = args.pop();
  return open(file, ...args, (error, fd) => {
    if (!error && typeof file === "string" && file.endsWith(".tmp") && file.startsWith(home + "\\")) {
      temporary.add(fd);
    }
    callback(error, fd);
  });
};
const close = fs.close;
fs.close = function (fd, callback) {
  temporary.delete(fd);
  return close(fd, callback);
};
const sync = fs.fsync;
fs.fsync = function (fd, callback) {
  if (!temporary.has(fd)) return sync(fd, callback);
  audit("volatile tmp");
  process.nextTick(callback, null);
};

const spawn = cp.ChildProcess.prototype.spawn;
const children = new Set();
const serving = process.env.TRIAL_SERVER === "1";
const envPairs = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TMP", "TEMP", "SystemRoot",
  "PATH", "CODEX_HOME", "CODEX_SQLITE_HOME", "DO_NOT_TRACK", "CI", "NO_COLOR"].map(key => key + "=" + process.env[key]);
envPairs.push("GIT_CEILING_DIRECTORIES=" + home, "GIT_TERMINAL_PROMPT=0");
cp.ChildProcess.prototype.spawn = function (options) {
  const [file, ...args] = options.args;
  if (!serving || options.file !== binary || file !== binary) deny("process");
  const version = args.length === 1 && args[0] === "--version";
  if (!version && JSON.stringify(args) !== '["app-server","-c","thread_unload_delay_secs=0"]') {
    deny("provider mode");
  }
  checkBinary(tools, binary);
  checkHome(join(home, "codex"));
  audit(version ? "codex version" : "codex app-server");
  const result = spawn.call(this, {
    ...options, envPairs, cwd: join(home, "work"), detached: false, windowsHide: true,
    windowsVerbatimArguments: false,
  });
  children.add(this);
  this.once("close", () => children.delete(this));
  return result;
};
for (const key of ["spawnSync", "execSync", "execFileSync"]) cp[key] = block(key);
syncBuiltinESMExports();

audit("guard " + process.pid);
process.on("exit", () => {
  for (const child of children) child.kill();
});
if (isMainThread && serving) {
  process.stdin.on("end", () => process.emit("SIGTERM"));
  process.stdin.resume();
}
