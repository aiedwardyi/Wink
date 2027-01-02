// The relay stores only events its own build of usage-stats.ts knows, so a release checks the prod relay
// reports this id at /v1/healthz (scripts/check-stats-relay.mjs). Every non-function export is hashed, so a new list counts too.

import { createHash } from "node:crypto";
import { z } from "zod";
import * as stats from "./usage-stats.ts";

export type StatsExport =
  | z.ZodType | number | readonly (string | number)[] | Readonly<Record<string, readonly string[]>> | ((...args: never[]) => void);

export function statsSchemaId(exports: Readonly<Record<string, StatsExport>> = stats): string {
  // Sorted: a bundler's namespace object need not keep Node's key order.
  const parts = Object.keys(exports).sort().flatMap((key) => {
    const value = exports[key];
    if (value instanceof Function) return [];
    return [[key, value instanceof z.ZodType ? z.toJSONSchema(value, { unrepresentable: "any" }) : value]];
  });
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

export const STATS_SCHEMA_ID = statsSchemaId();
