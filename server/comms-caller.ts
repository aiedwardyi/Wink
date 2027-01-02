import { randomBytes } from "node:crypto";
import { internalAccess, type ToolCaller, type ToolRole, type ToolScope } from "./tool-access.ts";

const INTERNAL = "/api/internal/";

/** A bot's own token opens only the routes its tools call (Antigravity hands them all its token), plus its own worker map; the boot token is the desktop app's and opens the rest. */
export function botRoute(path: string, botId: string, role: ToolRole = "owner"): boolean {
  if (path.startsWith(INTERNAL)) return internalAccess(path.slice(INTERNAL.length), role);
  return /^\/api\/verify\/runs\/[a-z0-9-]{8,64}\/(?:live|replay)$/.test(path) || path.startsWith(`/api/bots/${botId}/map/`) && /^(?:live|file|repo|flow)$/.test(path.slice(`/api/bots/${botId}/map/`.length));
}

export class CommsCallers {
  /** The internal-route gate: a bot's own token opens only botRoute, any other caller needs the boot token. */
  allows(header: string | string[] | undefined, path: string, bootToken: (header: string | string[] | undefined) => boolean, roleOf?: (caller: ToolCaller) => ToolRole): boolean {
    const caller = this.resolve(header);
    return caller ? botRoute(path, caller.botId, roleOf?.(caller) ?? caller.scope?.role) : bootToken(header);
  }

  private readonly tokens = new Map<string, string>();
  private readonly callers = new Map<string, ToolCaller>();

  token(botId: string, threadId: string, scope?: ToolScope): string {
    const key = `${botId}\0${threadId}\0${scope?.role ?? "owner"}\0${scope?.room ?? ""}\0${scope?.privateHelper ? "1" : ""}\0${scope?.answersGuest ? "1" : ""}`;
    let token = this.tokens.get(key);
    if (!token) {
      token = randomBytes(24).toString("hex");
      this.tokens.set(key, token);
      this.callers.set(token, { botId, threadId, ...(scope && { scope }) });
    }
    return token;
  }

  resolve(header: string | string[] | undefined): ToolCaller | undefined {
    return typeof header === "string" && header.startsWith("Bearer ") ? this.callers.get(header.slice(7)) : undefined;
  }
}
