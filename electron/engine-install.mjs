import { createMacInstallLauncher, openBlankTerminal, openInstallTerminal } from "./terminal-launch.mjs";

export function registerEngineInstall(ipcMain, { trusted, server, copy, fetch = globalThis.fetch, locale, platform = process.platform,
  open = platform === "darwin" ? createMacInstallLauncher() : (install) => openInstallTerminal(install, platform), blank = () => openBlankTerminal(platform) }) {
  const inFlight = new Map();
  const macLaunched = new Set();
  const resolveInstall = async (instanceId) => {
    const { port, token } = server();
    const response = await fetch(`http://127.0.0.1:${port}/api/instances/${encodeURIComponent(instanceId)}/install`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error("Could not resolve engine install");
    const install = await response.json();
    if (!install?.command) throw new Error("Unknown engine install");
    return install;
  };
  ipcMain.handle("engine:install", async (event, instanceId, installOnly) => {
    if (!trusted(event)) throw new Error("Untrusted install caller");
    if (typeof instanceId !== "string" || !/^[\w.-]+$/.test(instanceId)) throw new Error("Invalid engine id");
    const pending = inFlight.get(instanceId);
    if (pending && (pending.until === undefined || pending.until > Date.now())) return pending.result;
    // Defer work until the pending promise is stored, including synchronous server failures.
    const attempt = { result: Promise.resolve().then(async () => {
      try {
        const install = await resolveInstall(instanceId).catch((error) => {
          // A prior dispatch may still be active even if the descriptor is unavailable.
          if (platform === "darwin" && !macLaunched.has(instanceId)) return null;
          throw error;
        });
        if (!install) return "manual";
        const spec = installOnly === true || (platform === "win32" && install.login) ? { ...install, signInCommand: undefined } : install;
        const localized = locale ? { ...spec, locale: locale() } : spec;
        let running;
        try {
          running = platform === "darwin" ? await open(localized, instanceId) : await open(localized);
        } catch (error) {
          if (platform === "darwin") throw error;
          console.error("[engine-install] terminal launch failed:", error);
        }
        if (running) {
          if (platform === "darwin") macLaunched.add(instanceId);
          if (platform === "win32") attempt.until = Date.now() + 10000;
          return "running";
        }
        macLaunched.delete(instanceId);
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
