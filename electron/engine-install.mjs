import { runMacInstall } from "./mac-install.mjs";
import { openBlankTerminal, openInstallTerminal } from "./terminal-launch.mjs";

export function registerEngineInstall(ipcMain, { trusted, server, copy, fetch = globalThis.fetch, locale, platform = process.platform,
  open, background = open ? undefined : runMacInstall, blank = () => openBlankTerminal(platform) }) {
  const inFlight = new Map();
  const launch = open ?? ((install) => openInstallTerminal(install, platform));
  const resolveInstall = async (instanceId, client) => {
    const { port, token } = server();
    const response = await fetch(`http://127.0.0.1:${port}/api/instances/${encodeURIComponent(instanceId)}/install`, {
      method: client ? "POST" : "GET",
      headers: { ...token ? { Authorization: `Bearer ${token}` } : {}, ...client ? { "x-wink-client": client } : {} },
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error("Could not resolve engine install");
    const install = await response.json();
    if (!install?.command) throw new Error("Unknown engine install");
    return install;
  };
  ipcMain.handle("engine:install", async (event, instanceId, installOnly, client) => {
    if (!trusted(event)) throw new Error("Untrusted install caller");
    if (typeof instanceId !== "string" || !/^[\w.-]+$/.test(instanceId)) throw new Error("Invalid engine id");
    const pending = inFlight.get(instanceId);
    if (pending && (pending.until === undefined || pending.until > Date.now())) return pending.result;
    // Defer work until the pending promise is stored, including synchronous server failures.
    const attempt = { result: Promise.resolve().then(async () => {
      try {
        const owner = installOnly !== true && typeof client === "string" && /^[0-9a-f]{32}$/.test(client) ? client : undefined;
        if (platform === "darwin" && background) {
          try {
            const install = await resolveInstall(instanceId);
            if (!await background({ ...install, signInCommand: undefined })) return "failed";
            // Only a finished install can request sign-in. A failed download leaves no pending request.
            if (owner && install.login) await resolveInstall(instanceId, owner).catch(() => {
              // The refreshed row still offers Sign In if the handoff failed.
              console.error("[engine-install] sign-in request failed");
            });
            return "installed";
          } catch {
            return "failed";
          }
        }
        const install = await resolveInstall(instanceId, owner).catch((error) => {
          if (platform === "darwin") return null;
          throw error;
        });
        // Only the launcher knows whether a previous attempt is still live.
        if (!install) return await launch(null, instanceId) ? "running" : "manual";
        const spec = installOnly === true || (!owner && platform === "win32" && install.login) ? { ...install, signInCommand: undefined } : install;
        const localized = locale ? { ...spec, locale: locale() } : spec;
        let running;
        try {
          running = platform === "darwin" ? await launch(localized, instanceId) : await launch(localized);
        } catch (error) {
          if (platform === "darwin") throw error;
          console.error("[engine-install] terminal launch failed:", error);
        }
        if (running) {
          if (platform === "win32") attempt.until = Date.now() + 10000;
          return "running";
        }
        copy(install.command);
        return await blank() ? "opened" : "copied";
      } finally {
        if (attempt.until === undefined) inFlight.delete(instanceId);
      }
    }) };
    inFlight.set(instanceId, attempt);
    return attempt.result;
  });
}
