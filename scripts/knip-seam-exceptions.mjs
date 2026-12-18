// Per-symbol dead-code exemptions for engine-seam files under
// scripts/engine-seams.json. Those files cannot carry JSDoc tags: any edit
// trips scripts/check-real-fixtures.mjs, so knip.json points here instead.
const EXCEPTIONS = new Map([
  ["server/drivers/acp/connection.ts", new Set(["AcpConnection"])],
  ["server/drivers/local-inject.ts", new Set(["INJECT_SEP"])],
  ["server/mcp-bridge.ts", new Set(["BRIDGE_INACTIVITY_MS"])],
  ["server/auto-review.ts", new Set(["AUTO_REVIEW_TIMEOUT_MS", "MAX_REVIEW_REASON_CHARS"])],
]);

export default function seamExceptions(options) {
  for (const group of ["exports", "types"]) {
    const issues = options.issues[group];
    if (!issues) continue;
    for (const [file, symbols] of EXCEPTIONS) {
      const reported = issues[file];
      if (!reported) continue;
      for (const symbol of symbols) {
        if (reported[symbol]) {
          delete reported[symbol];
          options.counters[group] -= 1;
        }
      }
      if (Object.keys(reported).length === 0) delete issues[file];
    }
  }
  return options;
}
