import { execFileSync } from "node:child_process";
import { freemem } from "node:os";

export function macAvailable(stats) {
  const size = Number(stats.match(/page size of (\d+) bytes/)?.[1]);
  let pages = 0;
  for (const [, count] of stats.matchAll(/^Pages (?:free|inactive|speculative|purgeable):\s*(\d+)/gm)) pages += Number(count);
  return pages * size;
}

export function memoryReader(free, { platform = process.platform, vmStat } = {}) {
  const raw = free ?? freemem;
  // An injected free count must not be mixed with this Mac's page counts.
  if (platform !== "darwin" || (free && !vmStat)) return raw;
  const read = vmStat ?? (() => execFileSync("/usr/bin/vm_stat", { encoding: "utf8", windowsHide: true }));
  return () => {
    try {
      const bytes = macAvailable(read());
      if (bytes > 0) return bytes;
    } catch {}
    return raw();
  };
}
