import { existsSync, readFileSync } from "node:fs";
import { freemem } from "node:os";

// HEAVY.lock stays in place when free (empty), so only a GO- reservation holds heavy work back.
export function checkHeavy(lock, free = freemem()) {
  if (free < 6 * 2 ** 30) throw new Error("Insufficient free RAM for the trial");
  if (existsSync(lock) && readFileSync(lock, "utf8").startsWith("GO-")) throw new Error("Heavy work is reserved");
}
