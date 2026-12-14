// Loaded before the pinned server in its own Node process.
const cp = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const dns = require("node:dns");
const os = require("node:os");
const { syncBuiltinESMExports } = require("node:module");

const { HOME: root, TRIAL_NODE, TRIAL_PORT } = process.env;
const workspace = path.join(root, "work");
const audit = kind => fs.appendFileSync(path.join(root, "isolation.log"), kind + "\n");
const denied = kind => {
  audit("blocked " + kind);
  return Object.assign(new Error("Trial blocked " + kind), { code: "EACCES" });
};
const block = kind => () => { throw denied(kind); };

if (!process.permission || process.permission.has("fs.write", path.dirname(root)) ||
    process.permission.has("fs.read", path.dirname(root))) {
  throw new Error("Missing trial filesystem boundary");
}

os.networkInterfaces = () => ({});
os.hostname = () => "trial";
os.userInfo = () => ({ username: "trial", homedir: root, uid: -1, gid: -1, shell: null });
net.Socket.prototype.connect = block("connect");
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  const { port, host } = typeof args[0] === "object" ? args[0] : { port: args[0], host: args[1] };
  if (host !== "127.0.0.1" || String(port) !== TRIAL_PORT) throw denied("listen");
  audit("listen " + host + " " + port);
  return listen.apply(this, args);
};
globalThis.fetch = async () => { throw denied("fetch"); };
const datagrams = require("node:dgram");
datagrams.createSocket = block("datagram");
datagrams.Socket = new Proxy(datagrams.Socket, { construct: block("datagram"), apply: block("datagram") });
for (const api of [dns, dns.promises]) {
  api.Resolver = new Proxy(api.Resolver, { construct: block("dns"), apply: block("dns") });
  for (const key of Object.keys(api)) {
    if (!/^(lookup|resolve|reverse)/.test(key)) continue;
    const lookup = api[key];
    api[key] = (name, ...args) => {
      if (key === "lookup" && name === "127.0.0.1") return lookup(name, ...args);
      throw denied("dns");
    };
  }
}

// Node 26 forbids fsync under --permission. These disposable temp files need no crash recovery.
const temporary = new Set();
const open = fs.open;
fs.open = function (file, ...args) {
  const callback = args.pop();
  return open(file, ...args, (error, fd) => {
    if (!error && typeof file === "string" && file.endsWith(".tmp") && file.startsWith(root + path.sep)) {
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
cp.ChildProcess.prototype.spawn = function (options) {
  const binary = path.join(root, "bin", "codex.exe");
  const acp = options.file === path.join(root, "bin", "acp.exe");
  if (!acp && options.file !== binary) {
    audit("blocked process " + path.basename(options.file).replace(/[^a-zA-Z0-9_.-]/g, ""));
    const missing = path.join(binary, "unavailable.exe");
    return spawn.call(this, { ...options, file: missing, args: [missing], windowsHide: true });
  }
  const args = options.args.slice(1);
  if (!acp && !args.includes("app-server") && !args.includes("--version")) throw denied("provider mode");
  const env = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TMP", "TEMP", "SystemRoot", "PATH", "CODEX_HOME"]
    .map(key => key + "=" + process.env[key]);
  const provider = acp ? "acp" : "codex";
  const fixture = path.join(root, provider + ".mjs");
  const trace = path.join(root, "fixture.ndjson");
  audit("fixture " + provider);
  return spawn.call(this, {
    ...options, envPairs: env, file: TRIAL_NODE, cwd: workspace,
    args: [TRIAL_NODE, "--permission", "--allow-fs-read=" + fixture, "--allow-fs-write=" + trace,
      fixture, ...(!acp && args.includes("--version") ? ["--version"] : [])],
    detached: false, windowsHide: true, windowsVerbatimArguments: false,
  });
};
for (const key of ["spawnSync", "execSync", "execFileSync"]) cp[key] = block(key);
syncBuiltinESMExports();

audit("guard " + process.pid);
if (require("node:worker_threads").isMainThread && process.env.TRIAL_SERVER === "1") {
  process.stdin.on("end", () => process.emit("SIGTERM"));
  process.stdin.resume();
}
