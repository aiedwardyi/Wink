import { spawn } from "node:child_process";
import { copyFile, lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { executable, verifyExecutable } from "./release.mjs";
import { nativeHistory } from "../compare/native-history.ts";
import { createProfile } from "./profile.mjs";
import { takeSetup } from "../setup/live.mjs";

// A virus scan on a slow laptop can hold each start of the engine for many seconds. Only a stuck one is ended.
const patience = 120000;

export async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

async function prepare(root, profile) {
  if (typeof root !== "string" || !/^[a-z]:[\\/]/i.test(root) || /["*?\r\n]/.test(root)) {
    throw new Error("Expected an absolute local workspace");
  }
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Requires Windows x64");
  root = resolve(root);
  const parent = dirname(root);
  if (await realpath(parent) !== parent) throw new Error("Linked workspace parent");
  if (!profile) {
    try {
      await mkdir(root);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    if ((await lstat(root)).isSymbolicLink() || await realpath(root) !== root || (await readdir(root)).length) {
      throw new Error("Expected an empty disposable workspace");
    }
  }
  await verifyExecutable();
  const live = profile?.prepareHost();
  await mkdir(join(root, "work"));
  if (!live) await mkdir(join(root, "codex"));
  for (const dir of ["bin", "app", "local", "tmp", "t3", "t3/userdata"]) {
    await mkdir(join(root, dir));
  }
  const providerInstances = {};
  for (const driver of ["claudeAgent", "cursor", "fx", "opencode", "antigravity", "kiro", "pi", "muse", "acpRegistry"]) {
    providerInstances[driver] = { driver, enabled: false };
  }
  const binaryPath = live?.binaryPath ?? join(root, "bin", "codex.exe");
  if (!live) {
    for (const name of ["guard.cjs", "codex.mjs", "acp.mjs"]) {
      await copyFile(join(import.meta.dirname, name), join(root, name));
    }
    const commandPath = join(root, "bin", "acp.exe");
    await writeFile(binaryPath, "", { flag: "wx" });
    await writeFile(commandPath, "", { flag: "wx" });
    providerInstances.acp = {
      driver: "acpRegistry", enabled: true, config: { source: "local", commandPath, customModels: ["scripted"] },
    };
  }
  providerInstances.codex = {
    driver: "codex", enabled: true,
    config: { binaryPath, homePath: profile?.homePath ?? join(root, "codex"), ...(live && { setupMode: "existing" }) },
  };
  await writeFile(join(root, "t3/userdata/settings.json"), JSON.stringify({
    providerInstances, promptSuggestionsEnabled: false, automaticGitFetchInterval: 0,
    defaultRuntimeMode: "approval-required",
    defaultModelSelection: { instanceId: "codex", model: live?.model ?? "gpt-5.4" },
  }), { flag: "wx" });
  return root;
}

function environment(root, port, profile) {
  const live = profile?.live;
  const opts = [
    "--permission", "--allow-worker", "--allow-addons",
    '--allow-fs-read="C:/Program Files/T3Code/policy.json"',
    '--require="' + (live?.guard ?? join(root, "guard.cjs")) + '"',
    ...(live ? [live.guard, live.validator, live.tools].map(file => '--allow-fs-read="' + file + '"') : []),
    '--allow-fs-read="' + dirname(executable) + '"',
    '--allow-fs-read="' + root + '"', '--allow-fs-write="' + root + '"',
  ];
  return {
    SystemRoot: process.env.SystemRoot, PATH: join(root, "bin"), HOME: root, USERPROFILE: root,
    APPDATA: join(root, "app"), LOCALAPPDATA: join(root, "local"), TEMP: join(root, "tmp"),
    TMP: join(root, "tmp"), CLAUDE_CONFIG_DIR: join(root, "claude"),
    T3CODE_HOST: "127.0.0.1", T3CODE_PORT: String(port), T3CODE_NO_BROWSER: "true",
    T3CODE_HOME: join(root, "t3"), T3CODE_TELEMETRY_ENABLED: "false", T3CODE_PORT_DISCOVERY: "0",
    DO_NOT_TRACK: "1", CI: "1", NO_COLOR: "1", NODE_OPTIONS: opts.join(" ").replaceAll("\\", "/"),
    ...(live ? { ...profile.env, TRIAL_CODEX: live.binaryPath }
      : { CODEX_HOME: join(root, "codex"), TRIAL_NODE: process.execPath }), TRIAL_PORT: String(port),
  };
}

export async function startServer(root, { browser = false } = {}) {
  return launch(root, browser);
}

export async function startLiveServer(root, { browser = false, provider } = {}) {
  if (typeof browser !== "boolean") throw new TypeError("Expected a browser flag");
  const profile = takeSetup(root, provider) ?? createProfile(root, provider);
  return launch(profile.home, browser, profile);
}

async function launch(root, browser, profile) {
  root = await prepare(root, profile);
  const port = await freePort();
  const env = environment(root, port, profile);
  const cwd = join(root, "work");
  return launchConfigured({ root, port, env, cwd, browser, profile, executable,
    servingEnv: { TRIAL_SERVER: "1", NODE_OPTIONS: env.NODE_OPTIONS + " --allow-net --allow-child-process" } });
}

export async function launchConfigured({ root, port, env, cwd, browser, profile, executable, servingEnv, attach, beforeLaunch }) {
  const state = join(root, "t3/userdata/server-runtime.json");
  const origin = "http://127.0.0.1:" + port;

  function run(args, serving = false) {
    if (serving || args[0] === "--version") profile?.check({ starting: true });
    const child = spawn(executable, args, {
      cwd, windowsHide: true, stdio: ["pipe", serving && !attach ? "ignore" : "pipe", "ignore"],
      env: serving ? { ...env, ...servingEnv } : env,
    });
    let out = "";
    if (!serving) child.stdout?.on("data", data => { out += data; });
    const closed = new Promise(finish => {
      child.once("error", () => finish(-1));
      child.once("close", finish);
    });
    const failure = () => new Error("T3 " + (serving ? "startup" : args[0]) + " failed");
    return { child, closed, failure, output: () => out.trim() };
  }

  async function command(args) {
    const cli = run(args);
    const timer = setTimeout(() => cli.child.kill(), patience);
    try {
      const code = await cli.closed;
      if (code !== 0) throw cli.failure();
      return cli.output();
    } finally {
      clearTimeout(timer);
    }
  }

  const version = await command(["--version"]);
  if (version !== "t3 v0.1.16") throw new Error("Unexpected T3 version " + version.slice(0, 80));
  const issue = async (...args) => {
    // T3's own default lifetime. The engine closes a live socket the moment its pass expires.
    const json = await command(["auth", "session", "issue", "--scope", "orchestration:read", "--json", ...args]);
    try {
      const { token, sessionId } = JSON.parse(json);
      if (token && sessionId) return { token, sessionId };
    } catch {}
    throw new Error("Invalid local T3 session response");
  };
  const revoke = session => command(["auth", "session", "revoke", session.sessionId]);
  let observer = await issue();
  const issueWeb = () => issue("--subject", "trial-browser", "--scope", "orchestration:operate");
  // The first issue initializes a new profile. The remaining clients are independent.
  const [commands, page] = await Promise.allSettled([
    issue("--subject", "mcp-client", "--scope", "orchestration:operate"),
    browser === true ? issueWeb() : undefined,
  ]);
  if (commands.status === "rejected" || page.status === "rejected") {
    const issued = [observer];
    for (const result of [commands, page]) if (result.status === "fulfilled" && result.value) issued.push(result.value);
    await Promise.allSettled(issued.map(revoke));
    throw commands.status === "rejected" ? commands.reason : page.reason;
  }
  let client = commands.value;
  let web = page.value;
  async function accepted({ token }) {
    const response = await Promise.race([
      fetch(origin + "/api/auth/session", {
        headers: { authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(30000),
      }),
      server.closed.then(() => { throw new Error("T3 server exited"); }),
    ]);
    if (!response.ok) throw new Error("T3 session check HTTP " + response.status);
    return (await response.json()).authenticated === true;
  }
  let renewing;
  // Every chat that lost its connection shares one check. Only a pass the engine no longer accepts is replaced.
  function renew() {
    return renewing ??= (async () => {
      if (closed) throw new Error("Trial closed");
      if (!await accepted(observer) && !closed) observer = await issue();
      if (!await accepted(client) && !closed) client = await issue("--subject", "mcp-client", "--scope", "orchestration:operate");
      if (web && !await accepted(web) && !closed) web = await issueWeb();
      if (closed) throw new Error("Trial closed");
      return { token: client.token, readToken: observer.token };
    })().finally(() => { renewing = undefined; });
  }
  let controller;
  const issueController = () => issue("--subject", "trial-stop", "--scope", "orchestration:operate");
  function prepareControl() {
    if (closed) return;
    if (controller) return controller;
    const held = controller = issueController();
    held.catch(error => {
      if (controller === held) controller = undefined;
      console.warn("Chat control unavailable", error.name);
    });
    return held;
  }
  async function control(use) {
    if (closed) throw new Error("Trial closed");
    const held = prepareControl();
    if (!await accepted(await held) && controller === held && !closed) controller = undefined;
    const grant = await prepareControl();
    if (closed) throw new Error("Trial closed");
    return use(new WebSocket(origin.replace("http:", "ws:") + "/ws?orchestrationProtocol=2", {
      headers: { authorization: "Bearer " + grant.token },
    }));
  }
  let server, closing;
  let closed = false;
  function authorization() {
    if (closed || !web || server.child.exitCode !== null || server.child.signalCode !== null) {
      throw new Error("Trial browser unavailable");
    }
    return { authorization: "Bearer " + web.token };
  }
  const access = web && {
    origin,
    history: nativeHistory(origin, authorization),
    async session() {
      const response = await fetch(origin + "/api/auth/session", {
        headers: authorization(), redirect: "error", signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) throw new Error("Trial browser session refused");
      const state = await response.json();
      if (!state.authenticated || state.sessionId !== web.sessionId || state.sessionMethod !== "bearer-access-token" ||
          JSON.stringify(state.permissions) !== '["orchestration:read","orchestration:operate"]' ||
          JSON.stringify(state).includes(web.token)) throw new Error("Unexpected browser grant");
      return state;
    },
    rpc(ackWindow) {
      // Node's WebSocket supports handshake headers. The page never gets a bearer or ticket.
      return new WebSocket(origin.replace("http:", "ws:") + "/ws?orchestrationProtocol=2" + (ackWindow ? "&ackWindow=" + ackWindow : ""), {
        headers: authorization(),
      });
    },
  };
  // Adds a folder through the running engine, so a slow PC does not start the program once more.
  async function addFolder(folder, renewed = false) {
    const response = await fetch(origin + "/api/projects/mutate", {
      method: "POST", headers: { ...authorization(), "content-type": "application/json" },
      redirect: "error", signal: AbortSignal.timeout(60000),
      body: JSON.stringify({ type: "project.create", commandId: randomUUID(), projectId: randomUUID(),
        title: basename(folder) || folder, workspaceRoot: folder }),
    });
    if (response.status === 401 && !renewed) {
      await renew();
      return addFolder(folder, true);
    }
    if (!response.ok) throw new Error("T3 refused the folder with HTTP " + response.status);
    return response.json();
  }
  function close() {
    return closing ??= shutdown();
  }
  async function shutdown() {
    closed = true;
    let kill;
    try {
      if (!server) return;
      server.child.stdin.end();
      kill = setTimeout(() => server.child.kill(), 8000);
      const code = await server.closed;
      if (code !== 0 && code !== 130) throw new Error("T3 did not close cleanly");
    } finally {
      clearTimeout(kill);
      // A pass still being replaced is revoked below too.
      await renewing?.catch(() => {});
      try {
        try {
          if (controller) await revoke(await controller);
        } finally {
          if (web) await revoke(web);
        }
      } finally {
        try { await revoke(client); } finally { await revoke(observer); }
      }
    }
  }
  try {
    await beforeLaunch?.();
    server = run(["--no-browser", "--host", "127.0.0.1", "--port", String(port),
      "--auto-bootstrap-project-from-cwd"], true);
    attach?.(server.child);
    const until = Date.now() + patience;
    while (Date.now() < until) {
      if (!server.child.pid || server.child.exitCode !== null || server.child.signalCode !== null) throw server.failure();
      const data = await readFile(state, "utf8").catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      if (data) {
        const info = JSON.parse(data);
        if (attach && info.pid !== server.child.pid) {
          await delay(40);
          continue;
        }
        if (info.pid !== server.child.pid || info.origin !== origin || info.serverVersion !== "0.1.16") {
          throw new Error("Unexpected T3 server identity");
        }
        return { origin, token: client.token, readToken: observer.token, access, control, prepareControl, renew, close, closed: server.closed, cwd,
          ...(web && { addFolder: folder => addFolder(folder) }) };
      }
      await delay(40);
    }
    throw server.failure();
  } catch (error) {
    await close();
    throw error;
  }
}
