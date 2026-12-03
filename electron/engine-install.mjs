import { pastedInstall } from "../shared/install-paste.mjs";
import { openBlankTerminal, openInstallTerminal } from "./terminal-launch.mjs";

export function registerEngineInstall(ipcMain, { trusted, server, copy, fetch = globalThis.fetch, open = openInstallTerminal, blank = openBlankTerminal, platform = process.platform }) {
  const inFlight = new Map();
  ipcMain.handle("engine:install", async (event, instanceId, installOnly, client) => {
    if (!trusted(event)) throw new Error("Untrusted install caller");
    if (typeof instanceId !== "string" || !/^[\w.-]+$/.test(instanceId)) throw new Error("Invalid engine id");
    const pending = inFlight.get(instanceId);
    if (pending instanceof Promise) return pending;
    if (pending > Date.now()) return "running";
    // Defer work until the pending promise is stored, including synchronous server failures.
    const result = Promise.resolve().then(async () => {
      let running = false;
      try {
        const { port, token } = server();
        // Wink takes the sign-in for the asking tab in the same request, so a lost reply can't leave two owners.
        const handOff = installOnly !== true && typeof client === "string" && /^[0-9a-f]{32}$/.test(client);
        const response = await fetch(`http://127.0.0.1:${port}/api/instances/${encodeURIComponent(instanceId)}/install`, {
          method: handOff ? "POST" : "GET",
          headers: { ...token ? { Authorization: `Bearer ${token}` } : {}, ...handOff ? { "x-wink-client": client } : {} },
          redirect: "error",
          signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) throw new Error("Could not resolve engine install");
        const install = await response.json();
        if (!install?.command) throw new Error("Unknown engine install");
        const spec = installOnly === true ? { ...install, signInCommand: undefined } : install;
        try {
          running = await open(spec);
          if (running) return "running";
        } catch (error) {
          console.error("[engine-install] terminal launch failed:", error);
        }
        copy(pastedInstall(spec, platform));
        return await blank() ? "opened" : "copied";
      } finally {
        // Launchers report spawn, not completion; 10 seconds covers repeat taps without blocking later retries.
        if (running) inFlight.set(instanceId, Date.now() + 10000);
        else inFlight.delete(instanceId);
      }
    });
    inFlight.set(instanceId, result);
    return result;
  });
}
