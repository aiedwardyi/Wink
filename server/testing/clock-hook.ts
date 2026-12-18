// Preloaded with --import into a harness boot: while CLOCK_FILE holds "+<ms>" Date.now runs that far ahead, while it holds "=<ms>" Date.now stays there.
import { existsSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";

const file = process.env.CLOCK_FILE!;
const now = Date.now.bind(Date);
Date.now = () => {
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (text.startsWith("=")) return Number(text.slice(1));
  return now() + (text.startsWith("+") ? Number(text.slice(1)) : 0);
};

if (process.env.CLOCK_CPU_COUNTERS === "1") {
  const startedAt = now();
  const cores = os.cpus();
  // Idle CPU time must advance with the harness clock, even when no real time passes.
  os.cpus = () => {
    const elapsed = Date.now() - startedAt;
    return cores.map((core) => ({ ...core, times: { ...core.times, idle: core.times.idle + elapsed } }));
  };
  syncBuiltinESMExports();
}
