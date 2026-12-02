// Windows host control: the harness asks the desktop app for its private Cua
// daemon only when a guarded call needs it, and Stop ends it.
import { randomUUID } from "node:crypto";

import type { LocalComputerConnection } from "./local-computer.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";

export type CuaHostMessage = { type: "wink:cua-start" | "wink:cua-stop"; id: string };
type CuaState = { mode: string; reason?: string; mcpCommand?: string; mcpArgs?: string[]; mcpEnv?: Record<string, string> };
export type CuaMcp = { command: string; args: string[]; env: Record<string, string> };

const START_TIMEOUT_MS = 30_000;

export function createWindowsHost(port: { postMessage(message: CuaHostMessage): void } | undefined) {
  const waits = new Map<string, (state: CuaState) => void>();
  return {
    handleMessage(message: unknown): boolean {
      const reply = message as { type?: unknown; id?: unknown; connection?: CuaState } | null;
      if (reply?.type !== "wink:cua-state" || typeof reply.id !== "string") return false;
      waits.get(reply.id)?.(reply.connection ?? { mode: "unavailable" });
      waits.delete(reply.id);
      return true;
    },
    async ensure(): Promise<CuaMcp> {
      if (!port) throw new Error("Computer use on Windows needs the Wink desktop app");
      const id = randomUUID();
      const state = await new Promise<CuaState>((resolve) => {
        const timer = setTimeout(() => {
          waits.delete(id);
          resolve({ mode: "unavailable", reason: "the desktop app did not start Cua Driver in time" });
        }, START_TIMEOUT_MS);
        waits.set(id, (next) => {
          clearTimeout(timer);
          resolve(next);
        });
        port.postMessage({ type: "wink:cua-start", id });
      });
      if (state.mode !== "embedded" || !state.mcpCommand) throw new Error(state.reason ?? "Cua Driver is not available");
      return { command: state.mcpCommand, args: state.mcpArgs ?? [], env: state.mcpEnv ?? {} };
    },
    stop(): void {
      port?.postMessage({ type: "wink:cua-stop", id: randomUUID() });
    },
  };
}

/** The computer mount a Windows turn gets: the guard proxy, never the driver itself. */
export function windowsComputerMcp({ url, token, botId, threadId }: { url: string; token: string; botId: string; threadId: string }): LocalComputerConnection {
  return {
    command: process.execPath,
    args: [SPAWNED_PROXIES.cuaGuard],
    env: { ELECTRON_RUN_AS_NODE: "1", OMB_CUA_URL: url, OMB_CUA_TOKEN: token, OMB_BOT_ID: botId, OMB_THREAD_ID: threadId },
    platform: "win32",
    scope: "local-computer",
  };
}
