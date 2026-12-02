// Windows host control: one private Cua daemon, started on the first computer
// call and stopped by the turn's Stop. Nothing here runs at app start.
import fs from "node:fs";
import path from "node:path";

export const WINDOWS_HOST_BUNDLE_ID = "com.openmausbot.app";

const INPUT_TOOLS = [
  "click", "double_click", "right_click", "scroll", "drag",
  "type_text", "set_value", "press_key", "hotkey", "invoke_menu",
];

// Daemon-side layer under the harness guard: deny by default, background input
// only, window scope only, no launches. The daemon reads it once at start.
export const WINDOWS_POLICY = [
  "allow:",
  "  tools:",
  ...["list_apps", "list_windows", "get_screen_size", "get_window_state", "zoom", "start_session", "end_session", "get_session", "list_sessions"]
    .map((tool) => `    - ${tool}`),
  "  rules:",
  ...INPUT_TOOLS.flatMap((tool) => [
    `    - tool: ${tool}`,
    "      constraints:",
    "        delivery_mode: { optional: true, allowed: [background] }",
    "        scope: { optional: true, allowed: [window] }",
    "        target: { optional: true, allowed: [] }",
  ]),
  "deny:",
  "  tools:",
  "    - bring_to_front",
  "    - run_script",
  "    - launch_app",
  "",
].join("\n");

/** The answer to one harness message: "stopped" only once the daemon is confirmed gone. */
export async function answerCuaMessage(message, host) {
  if (message.type === "wink:cua-start") {
    try {
      return await host().ensure();
    } catch (error) {
      return { mode: "unavailable", reason: error instanceof Error ? error.message : String(error) };
    }
  }
  try {
    await host(false)?.stop();
    return { mode: "stopped" };
  } catch (error) {
    console.error("[cua] Windows stop failed:", error);
    return { mode: "unavailable", reason: `Cua Driver did not stop: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export function createWindowsCuaHost({ loadSdk, binary, userData }) {
  let host = null;
  let starting = null;

  async function start() {
    const sdk = await loadSdk();
    const policyPath = path.join(userData, "cua-policy.yaml");
    fs.mkdirSync(userData, { recursive: true });
    fs.writeFileSync(policyPath, WINDOWS_POLICY, "utf8");
    const next = sdk.EmbeddedCuaDriverHost.withOptions(sdk.EmbeddedDriverHostOptions.create({
      binaryPath: binary,
      hostBundleId: WINDOWS_HOST_BUNDLE_ID,
      permissionMode: sdk.EmbeddedPermissionMode.Standard,
      approveSessionPolicy: false,
      dangerouslyBypassApprovals: false,
      environment: [],
      inheritStderr: false,
      noOverlay: true,
      captureStderr: true,
    }));
    // The embedded env allowlist refuses the policy variable; the daemon inherits it instead.
    const previous = process.env.CUA_DRIVER_POLICY_FILE;
    process.env.CUA_DRIVER_POLICY_FILE = policyPath;
    try {
      const connection = await next.start();
      host = next;
      return {
        mode: "embedded",
        pid: connection.pid,
        socketPath: connection.socketPath,
        mcpCommand: connection.mcp.command,
        mcpArgs: [...connection.mcp.args],
        mcpEnv: Object.fromEntries(connection.mcp.environment.map(({ name, value }) => [name, value])),
      };
    } catch (error) {
      const stderr = next.lastDiagnostics?.()?.stderr;
      try {
        await next.stop();
      } catch {}
      next.uniffiDestroy?.();
      throw new Error(`${error?.inner?.reason ?? error?.message ?? error}${stderr ? `: ${String(stderr).slice(-400)}` : ""}`);
    } finally {
      if (previous === undefined) delete process.env.CUA_DRIVER_POLICY_FILE;
      else process.env.CUA_DRIVER_POLICY_FILE = previous;
    }
  }

  return {
    ensure() {
      starting ??= start().catch((error) => {
        starting = null;
        throw error;
      });
      return starting;
    },
    async stop() {
      const pending = starting;
      starting = null;
      if (pending) await pending.catch(() => {});
      const current = host;
      host = null;
      if (!current) return;
      try {
        await current.stop();
      } finally {
        current.uniffiDestroy?.();
      }
    },
    running: () => host !== null,
  };
}
