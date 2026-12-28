// Non-pausing logpoints in the fixture server keep diagnostics out of the product.
import { readFileSync } from "node:fs";
import { Session } from "node:inspector";

import { ProviderRegistry } from "../harness/registry.ts";
import { watchFixtureChildren } from "./cleanup.ts";

// Drivers request shutdown before their CLIs release the fixture workspace on Windows.
const childrenClosed = watchFixtureChildren();
const disposeAll = ProviderRegistry.prototype.disposeAll;
ProviderRegistry.prototype.disposeAll = async function () {
  try {
    await disposeAll.call(this);
  } finally {
    await childrenClosed();
  }
};

const session = new Session();
session.connect();
session.post("Debugger.enable");

function watch(file: string, statement: string, fields: string) {
  const url = new URL("../" + file + ".ts", import.meta.url);
  const lineNumber = readFileSync(url, "utf8").split("\n").findIndex(line => line.includes(statement));
  if (lineNumber < 0) throw new Error("Missing limit wait logpoint: " + statement);
  session.post("Debugger.setBreakpointByUrl", {
    url: url.href, lineNumber,
    condition: `(process.send("limit wait " + JSON.stringify({ elapsedMs: Math.round(performance.now()), ${fields} })), false)`,
  });
}

const probe = "claude-usage-probe";
const login = 'candidate: account?.id ?? "deskClaude"';
watch(probe, "return sameGeneration ?", `${login}, cacheHit: true, reason: !sameGeneration ? "generation" : !cached.settled ? "pending" : cached.observedAt === undefined ? "failed read" : "report"`);
watch(probe, "if (windows?.length) resolve", `${login}, cacheHit: false, reason: windows?.length ? "CLI answered" : "provider unavailable"`);
watch(probe, "if (observedAt === undefined", `${login}, cacheHit: false, saveAgeMs: receivedAt - after?.cachedUsageUtilization?.fetchedAtMs,
  reason: observedAt === undefined ? "rejected save" : after?.cachedUsageUtilization?.fetchedAtMs > receivedAt ? "clock skew" : "report",
  readMs: receivedAt - startedAt`);

const scan = "thread: row.threadId, scanMs: Date.now() - sourceNow";
watch("limit-wait", "for (const slot of candidates)", `${scan}, order: candidates.map(slot => slot.id)`);
watch("limit-wait", "chain.attempted.add(alias(target))", `${scan}, candidate: target.id, engine: target.engine`);
watch("limit-wait", "const candidateReset =", `${scan}, candidate: candidate.id, reason: result.error ?? result.status ?? (result.report ? "no capacity" : "no observation")`);
watch("limit-wait", "chain.destination = { slot: target", `${scan}, candidate: target.id, chosen: target.engine`);
