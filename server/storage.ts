import { storageReportSchema, type StorageReport } from "../src/lib/storage-report.ts";
import { storageGrant } from "./terminal-grant.ts";
import type { TerminalBridgeAccess } from "./terminal-snapshot.ts";

/** Leftover bot folders on the desktop, and its Clean up, for every screen including the phone. */
export async function storageResponse(
  access: TerminalBridgeAccess | null,
  clean: boolean,
  shown?: number,
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; body: StorageReport | { error: string } }> {
  if (!access) return { status: 503, body: { error: "storage unavailable" } };
  let res: Response;
  try {
    res = await fetchImpl(`${access.url}/v1/storage${clean ? `/clean?at=${shown ?? ""}` : ""}`, {
      method: clean ? "POST" : "GET",
      headers: { authorization: `Bearer ${storageGrant(access.token)}` },
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    return { status: 502, body: { error: "storage unreachable" } };
  }
  if (res.status === 503) return { status: 503, body: { error: "storage unavailable" } };
  if (!res.ok) return { status: 502, body: { error: `storage: HTTP ${res.status}` } };
  const parsed = storageReportSchema.safeParse(await res.json().catch(() => null));
  return parsed.success ? { status: 200, body: parsed.data } : { status: 502, body: { error: "storage: bad report" } };
}
