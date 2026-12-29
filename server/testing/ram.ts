const GB = 1024 ** 3;

export const scarce = [
  ["darwin", "full"],
  ["win32", "cached"],
  ["linux", "cached"],
] as const;

export function ram(platform: NodeJS.Platform, state: "cached" | "full", size = 16_384) {
  const total = 32 * GB;
  const free = 64 * 1024 ** 2;
  const files = state === "cached" ? 20 * GB - free : 0;
  const wired = 2 * GB;
  const active = total - free - files - wired;
  const vmStat = () => `Mach Virtual Memory Statistics: (page size of ${size} bytes)
Pages free: ${free / size}.
Pages active: ${active / size}.
Pages inactive: ${files / size}.
Pages speculative: 0.
Pages wired down: ${wired / size}.
Pages purgeable: 0.
File-backed pages: ${files / size}.`;
  return {
    totalmem: () => total,
    freemem: () => free,
    memory: { platform, vmStat },
  };
}
