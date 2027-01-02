// The release refuses a commit whose stats schema the prod relay does not read: the relay drops events it does not know,
// and 1.0.303-1.0.316 lost every new install's Quick picker that way.
// Needs the install (zod): release.yml runs it in the prepare job.
import { pathToFileURL } from "node:url";
import { STATS_SCHEMA_ID } from "../shared/stats-schema-id.ts";

// wink-relay update rewrites the config from its flags, so a redeploy without the key turns stats off.
const FIX = "redeploy the relay from this commit first, with --stats-read-key-sha256";

export async function statsRelayGap(statsUrl) {
  const healthz = new URL("/v1/healthz", statsUrl);
  let read;
  try {
    const res = await fetch(healthz, { redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (res.ok) read = (await res.json()).statsSchema ?? "none";
  } catch {}
  if (read === STATS_SCHEMA_ID) return null;
  if (read === undefined) return `could not read ${healthz}: check the relay is up, or ${FIX}`;
  return `the stats relay at ${healthz.host} reads stats schema ${read}, this commit sends ${STATS_SCHEMA_ID}: ${FIX}`;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.env.WINK_STATS_URL?.trim();
  const gap = url ? await statsRelayGap(url) : null;
  console.log(gap ?? (url ? `the stats relay reads stats schema ${STATS_SCHEMA_ID}` : "no WINK_STATS_URL: this release sends no stats"));
  process.exitCode = gap ? 1 : 0;
}
