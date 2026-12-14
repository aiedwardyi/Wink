// Preloaded with --import into a harness boot: every read of a task record, its stage or its marks fails with EIO while
// TASK_READ_FAULTS holds a file named for its thread id, as on a disk read error or a program holding it, until that file goes.
import fs, { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";

const faults = process.env.TASK_READ_FAULTS!;
const read = fs.readFileSync as (...args: unknown[]) => unknown;
fs.readFileSync = ((path: unknown, ...rest: unknown[]) => {
  if (typeof path === "string" && basename(dirname(path)) === "task-state" && existsSync(join(faults, basename(path).split(".")[0]!))) {
    throw Object.assign(new Error(`EIO: i/o error, read '${path}'`), { code: "EIO" });
  }
  return read(path, ...rest);
}) as typeof fs.readFileSync;
syncBuiltinESMExports();
