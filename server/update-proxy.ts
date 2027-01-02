import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { updateGrant } from "./terminal-grant.ts";
import type { TerminalBridgeAccess } from "./terminal-snapshot.ts";

export type UpdateAction = "state" | "check" | "download" | "install";

const updateStateMessageSchema = z.object({
  type: z.literal("openmausbot:update-state"),
  state: z.object({ status: z.string() }).passthrough(),
});

/** The desktop updater, proxied for clients without the Electron preload (remote browsers). */
export async function updateBridgeResponse(
  access: TerminalBridgeAccess | null,
  action: UpdateAction,
  fetchImpl: typeof fetch = fetch,
  before = Infinity,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!access) return { status: 200, body: { status: "unavailable" } };
  const waitMs = action === "check" ? 60_000 : 7_000;
  let res: Response;
  try {
    res = await fetchImpl(`${access.url}/v1/update/${action}`, {
      method: action === "state" ? "GET" : "POST",
      // A second less than the wait below, so the desktop never acts on a press answered as failed.
      headers: { authorization: `Bearer ${updateGrant(access.token)}`, "x-press-before": String(Math.min(before, Date.now() + waitMs - 1_000)) },
      signal: AbortSignal.timeout(waitMs),
    });
  } catch {
    return { status: 502, body: { error: "update bridge unreachable" } };
  }
  if (res.status === 404) return { status: 200, body: { status: "unavailable" } };
  if (!res.ok) return { status: 502, body: { error: `update bridge: HTTP ${res.status}` } };
  return { status: 200, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

/** Updater state pushed over Electron's private parent port, or null for any other message. */
export function updateStateFromMessage(message: unknown): Record<string, unknown> | null {
  const parsed = updateStateMessageSchema.safeParse(message);
  return parsed.success ? parsed.data.state : null;
}

const UPDATE_PASS_TTL_MS = 24 * 60 * 60_000;
const UPDATE_PASS_MAX = 64;
const UPDATE_PASS_PATHS = new Set(["/api/update/now", "/api/update/check", "/api/update/download", "/api/update/install"]);

/** Short-lived pass letting a signed-in direct browser reach the updater over a fresh uncredentialed HTTP/2 socket. */
export function createUpdatePasses(now: () => number = Date.now) {
  const passes = new Map<string, { valid: () => boolean; expiresAt: number }>();
  const digest = (token: string) => createHash("sha256").update(token).digest("hex");
  return {
    issue(valid: () => boolean): string {
      const token = randomBytes(32).toString("hex");
      const hash = digest(token);
      if (passes.size >= UPDATE_PASS_MAX) passes.delete(passes.keys().next().value!);
      passes.set(hash, { valid, expiresAt: now() + UPDATE_PASS_TTL_MS });
      return token;
    },
    allows(header: string | string[] | undefined, method: string, path: string): boolean {
      if (!header || Array.isArray(header) || !/^[a-f0-9]{64}$/.test(header)) return false;
      if (!UPDATE_PASS_PATHS.has(path) || method !== (path === "/api/update/now" ? "GET" : "POST")) return false;
      const hash = digest(header);
      const entry = passes.get(hash);
      if (!entry) return false;
      if (now() >= entry.expiresAt || !entry.valid()) {
        passes.delete(hash);
        return false;
      }
      return true;
    },
  };
}
