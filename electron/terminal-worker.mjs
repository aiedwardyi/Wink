import path from "node:path";
import { claudeSessionArgs, codexSessionArgs, quoteWindows } from "./worker-session.mjs";

export { quoteWindows };

export async function resolveWorkerLaunch(access, bridge, input, fetchImpl = fetch) {
  if (!access?.token || !bridge?.token) throw new Error("Worker launch service is unavailable");
  const response = await fetchImpl(`${access.url}/api/internal/worker-launch`, {
    method: "POST", redirect: "error",
    headers: { authorization: `Bearer ${access.token}`, "content-type": "application/json", "x-orbit-terminal-host": bridge.token },
    // A move reads the usage of each sign-in it tries, and waits for the moves before it. A wait outlasts an AI update (5 min, then 10 s to stop it).
    body: JSON.stringify(input), signal: AbortSignal.timeout(input.move ? 180_000 : input.wait ? 330_000 : 10_000),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || "Worker launch was refused");
  return body.launch;
}

export function managedWorkerCommand(worker, environment, platform, binDir) {
  const quote = platform === "win32" ? quoteWindows : (value) => `'${value.replace(/'/g, "'\\''")}'`;
  let args = worker.args.map((arg) => arg.replace(/\u0000(ORBIT_[A-Z_]+)\u0000/g, (placeholder, name) => /^ORBIT_(?:MSG_AUTH|MSG_TOKEN|WEB_AUTH)$/.test(name) ? placeholder : environment[name] ?? ""));
  if (worker.workerSettings && binDir) args.push("--settings", path.join(binDir, "claude-worker.json"));
  if (worker.session && binDir && platform === "win32") {
    if (worker.session.engine === "claude" && !worker.workerSettings) args = claudeSessionArgs(args, binDir);
    if (worker.session.engine === "codex") {
      const auto = args.some((arg, i) => arg === "approval_policy='never'" && args[i - 1] === "-c");
      args.push(...codexSessionArgs(binDir, platform, !auto));
    }
  }
  const quoted = args.map((arg) => {
    const parts = arg.split(/\u0000(ORBIT_(?:MSG_AUTH|MSG_TOKEN|WEB_AUTH))\u0000/g);
    if (parts.length === 1) return quote(arg);
    const values = parts.map((part, index) => index % 2 ? platform === "win32" ? `$env:${part}` : `"$${part}"` : quote(part));
    return platform === "win32" ? `(${values.join(" + ")})` : values.join("");
  });
  // Windows PowerShell strips JSON quotes when passing a native argument.
  const settings = args.indexOf("--settings") + 1;
  if (platform === "win32" && worker.clearEnv?.includes("GEMINI_API_KEY") && settings) {
    const legacy = quote(args[settings].replaceAll('"', '\\"'));
    quoted[settings] = `$(if ($PSNativeCommandArgumentPassing -in 'Standard','Windows') { ${quoted[settings]} } else { ${legacy} })`;
  }
  const command = `${platform === "win32" ? "& " : ""}${[quote(worker.executable), ...quoted].join(" ")}`;
  // The pane shell outlives the worker, so a launch-only secret leaves its environment on any exit.
  const clear = (worker.clearEnv ?? []).filter((name) => /^[A-Z][A-Z0-9_]*$/.test(name));
  if (!clear.length) return command;
  // The INT trap keeps Ctrl+C from aborting the list; `exit` stops sh from exec-ing the worker in place of the trap.
  return platform === "win32" ? `try { ${command} } finally { ${clear.map((name) => `Remove-Item Env:${name} -ErrorAction SilentlyContinue`).join("; ")} }`
    : `(trap : INT; ${command}; exit); unset ${clear.join(" ")}`;
}

export function unroutedWorkerCommand(worker, command, binDir) {
  if (!binDir) return command;
  let args = [...worker.args];
  if (worker.session.engine === "claude" && !worker.workerSettings) args = claudeSessionArgs(args, binDir);
  if (worker.session.engine === "codex") args.push(...codexSessionArgs(binDir, "win32"));
  return args.length ? [command.trimEnd(), ...args.map(quoteWindows)].join(" ") : command;
}
