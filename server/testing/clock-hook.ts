// Preloaded with --import into a harness boot: while CLOCK_FILE holds "+<ms>" every clock runs that far ahead, while it holds "=<ms>" they stay there.
import { existsSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";

const file = process.env.CLOCK_FILE!;
const now = Date.now.bind(Date);
const elapsed = performance.now.bind(performance);
const at = (real: number) => {
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (text.startsWith("=")) return Number(text.slice(1));
  return real + (text.startsWith("+") ? Number(text.slice(1)) : 0);
};
Date.now = () => at(now());

// Time really passes in these tests, for waits on elapsed time and on uptime too. Half a millisecond keeps a floor on the same one.
performance.now = () => at(performance.timeOrigin + elapsed()) + 0.5 - performance.timeOrigin;
const boot = Math.round(now() - os.uptime() * 1000);
os.uptime = () => (at(now()) - boot + 0.5) / 1000;

if (process.env.CLOCK_CPU_COUNTERS === "1") {
  const startedAt = now();
  const cores = os.cpus();
  // Idle CPU time must advance with the harness clock, even when no real time passes.
  os.cpus = () => {
    const elapsed = Date.now() - startedAt;
    return cores.map((core) => ({ ...core, times: { ...core.times, idle: core.times.idle + elapsed } }));
  };
}
syncBuiltinESMExports();
