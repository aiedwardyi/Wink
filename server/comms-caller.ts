import { randomBytes } from "node:crypto";

const BOT_ROUTE = /^\/api\/(?:internal\/(?:agents|ask-bot|ask-user|board-post|board-search|call-api|computer-control|connectors\/(?:mcp|request)|create-bot|create-channel|delegate-bot|delegations\/[^/]+|generate-image|goal|group-lesson|import-memory|keep-going|launch-note|my-chats|pc-load|post-to-group|post-to-owner|react|request-credential|room-fix|routine-requests|routines|show-image|spawn-usage|task-state|team-report|usage|verify-site|wake|web-read|worker-playbook)|verify\/runs\/[a-z0-9-]{8,64}\/(?:live|replay))$/;

/** A bot's own token opens only the routes its tools call (Antigravity hands them all its token), plus its own worker map; the boot token is the desktop app's and opens the rest. */
export function botRoute(path: string, botId: string): boolean {
  if (path === "/api/internal/helper-jobs") return true;
  return BOT_ROUTE.test(path) || path.startsWith(`/api/bots/${botId}/map/`) && /^(?:live|file|repo|flow)$/.test(path.slice(`/api/bots/${botId}/map/`.length));
}

export class CommsCallers {
  /** The internal-route gate: a bot's own token opens only botRoute, any other caller needs the boot token. */
  allows(header: string | string[] | undefined, path: string, bootToken: (header: string | string[] | undefined) => boolean): boolean {
    const caller = this.resolve(header);
    return caller ? botRoute(path, caller.botId) : bootToken(header);
  }

  private readonly tokens = new Map<string, string>();
  private readonly callers = new Map<string, { botId: string; threadId: string }>();

  token(botId: string, threadId: string): string {
    const key = `${botId}\0${threadId}`;
    let token = this.tokens.get(key);
    if (!token) {
      token = randomBytes(24).toString("hex");
      this.tokens.set(key, token);
      this.callers.set(token, { botId, threadId });
    }
    return token;
  }

  resolve(header: string | string[] | undefined): { botId: string; threadId: string } | undefined {
    return typeof header === "string" && header.startsWith("Bearer ") ? this.callers.get(header.slice(7)) : undefined;
  }
}
