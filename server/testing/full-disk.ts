import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { vi } from "vitest";

export function fullDisk(needle: string) {
  const write = fs.writeFileSync;
  const spy = vi.spyOn(fs, "writeFileSync").mockImplementation((target, data, options) => {
    if (!String(data).includes(needle)) return write(target, data, options);
    write(target, "{", options);
    throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  });
  syncBuiltinESMExports();
  return () => {
    spy.mockRestore();
    syncBuiltinESMExports();
  };
}
