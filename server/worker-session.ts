import { randomUUID } from "node:crypto";
import { codexConfigArg } from "../electron/codex-pane-env.mjs";
import { opensAgain, type WorkerResume } from "./worker-resume.ts";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const CODEX_EFFORT_CONFIG = /^(\s*(?:model_reasoning_effort|"model_reasoning_effort"|'model_reasoning_effort')\s*=\s*["']?)([\w-]+)(["']?\s*)$/;

function workerOption(args: string[], name: string, short?: string) {
  for (let i = args.length - 1; i >= 0; i--) {
    if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1);
    if (args[i] === name || (short && args[i] === short)) return args[i + 1] ?? null;
  }
  return null;
}

export function workerModel(engine: string, args: string[]) {
  const explicit = workerOption(args, "--model", "-m");
  if (explicit || engine !== "codex") return explicit;
  let model: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const config = codexConfigArg(args[i], args[i + 1]);
    if (!config) continue;
    i += config.count - 1;
    const value = /^\s*(?:model|"model"|'model')\s*=\s*["']?([\w.:-]+)["']?\s*$/.exec(config.value ?? "");
    if (value) model = value[1];
  }
  return model;
}

export function workerSession(engine: string, args: string[], env: NodeJS.ProcessEnv, template?: { executable: string; args: string[] }, marks: Pick<WorkerResume, "movable" | "forkOf" | "left"> = {}) {
  engine = engine.toLowerCase();
  if (engine !== "claude" && engine !== "codex" && engine !== "grok" && !(engine === "agy" && marks.movable)) return undefined;
  for (const key of Object.keys(env)) {
    if (/^(?:CODEX_(?:THREAD|SESSION|TOOL_CALL)_ID|CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|CLAUDE_(?:CODE_)?SESSION(?:_ID)?)$/i.test(key)) delete env[key];
  }
  let nativeId: string | null = null;
  if (engine === "claude" && !args.some((arg) => arg.startsWith("-r") || /^(?:--resume|-c|--continue)(?:=|$)/.test(arg))) {
    nativeId = workerOption(args, "--session-id");
    if (nativeId && !UUID.test(nativeId)) throw new Error("Invalid worker session id");
    if (!nativeId) { nativeId = randomUUID(); args.push("--session-id", nativeId); }
  }
  let effort = workerOption(args, "--effort");
  let auto = engine === "codex" ? false : undefined;
  for (let i = 0; engine === "codex" && i < args.length; i++) {
    const config = codexConfigArg(args[i], args[i + 1]);
    if (!config) continue;
    i += config.count - 1;
    const { value } = config;
    const match = CODEX_EFFORT_CONFIG.exec(value ?? "");
    if (match) effort = match[2];
    if (value === "sandbox_mode='danger-full-access'") auto = true;
    if (/^(?:hooks|"hooks"|'hooks')(?:[.\s=]|$)/.test(value?.trim() ?? "")) throw new Error("Conflicting worker hook configuration");
  }
  if (engine === "codex" && args.includes("--dangerously-bypass-hook-trust")) throw new Error("Conflicting worker hook trust");
  const launchGeneration = randomUUID();
  // The desktop closes a finished helper by itself unless this says it could not open again.
  const reopens = template && (engine === "claude" || engine === "codex") && !opensAgain({ engine, nativeId: launchGeneration, template }) ? false : undefined;
  return { engine, launchGeneration, nativeId, model: workerModel(engine, args), effort,
    template, reopens, auto, movable: marks.movable, forkOf: marks.forkOf, left: marks.left };
}
