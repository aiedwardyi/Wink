import { spawn } from "node:child_process";
import { join } from "node:path";
import { once } from "node:events";
import { createTerminalBridge } from "../../electron/terminal-bridge.mjs";
import { createTerminalHost } from "../../electron/terminal-host.mjs";
import { readMailboxSecret } from "../../electron/terminal-mailbox.mjs";
import { resolveWorkerLaunch } from "../../electron/terminal-worker.mjs";
import { waitForExit } from "./cleanup.ts";
import { harnessToken } from "./harness-auth.ts";

const helper = `
  const env = process.env;
  process.once("message", async text => {
    const body = JSON.stringify({ text, messageId: crypto.randomUUID(), kind: "report" });
    const headers = { authorization: "Bearer " + env.ORBIT_MSG_AUTH, "content-type": "application/json",
      "x-orbit-pane": env.ORBIT_PANE, "x-orbit-bot": env.ORBIT_BOT, "x-orbit-teacher": env.ORBIT_TEACHER };
    for (let i = 0; i < 2; i++) {
      const res = await fetch(env.ORBIT_URL + "/api/mailbox", { method: "POST", headers, body });
      if (!res.ok) throw Error(await res.text());
    }
    process.disconnect();
  });
`;

export async function chatTerminal(home, url) {
  const panes = new Map();
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  const mailbox = async () => ({ url, token: await readMailboxSecret(join(home, "user-data")) });
  const create = () => createTerminalHost({
    authorize() {}, owner: () => owner, resolveCwd: async () => home, mailbox,
    env: { SHELL: "/bin/sh" }, platform: "linux", setPriority() {},
    workerLaunch: async input => resolveWorkerLaunch({ url, token: await harnessToken(url) }, bridge.credentials(), input),
    loadPty: () => ({ spawn(_shell, _args, { env }) {
      const child = spawn(process.execPath, ["-e", helper], { cwd: home, windowsHide: true, env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
      const pty = { onData() {}, onExit() {}, write() {}, resize() {}, kill() {} };
      panes.set(env.ORBIT_PANE, { child, pty });
      return pty;
    } }),
  });
  let host = create();
  let bridge = createTerminalBridge({ host });
  return {
    access: await bridge.start(),
    async restart(botId) {
      const live = host.readBot(botId, { panesOnly: true }).panes;
      await bridge.close();
      await host.dispose();
      host = create();
      bridge = createTerminalBridge({ host });
      this.access = await bridge.start();
      for (const { sessionId: id, label } of live) {
        const run = { id, botId, label, engine: "claude", teacher: botId, cwd: home, spawnedAt: Date.now() };
        const pane = { cols: 120, rows: 30, start: run.spawnedAt, mark: { kind: "C", value: id + ";" } };
        await host.adoptPane(run, pane, { pty: panes.get(id).pty, replayed: Promise.resolve() }, await mailbox());
      }
    },
    async report(id, text) {
      const { child } = panes.get(id);
      const exited = once(child, "exit");
      child.send(text);
      if ((await exited)[0] !== 0) throw Error("Helper failed");
    },
    async close() {
      await Promise.all([...panes.values()].map(({ child }) => waitForExit(child, { signal: "SIGTERM" })));
      await host.dispose();
      await bridge.close();
    },
  };
}
