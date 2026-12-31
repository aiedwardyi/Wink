import { StatementSync } from "node:sqlite";
import { vi } from "vitest";

import { messageDatabase } from "../message-db.ts";

/** Counts the rows and statements this thread takes from the tables until vi.restoreAllMocks. */
export function countRows(): { rows: number; statements: number } {
  const count = { rows: 0, statements: 0 };
  // the look at the log's length once a turn reads no table
  const isLog = (statement: StatementSync) => statement.sourceSQL === "PRAGMA wal_checkpoint(NOOP)";
  // SAFETY: the three methods share one argument list; their overloads only split off the named parameters.
  const { get, all, iterate } = StatementSync.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (this: StatementSync, ...args: unknown[]) {
    const row = get!.apply(this, args) as ReturnType<StatementSync["get"]>;
    if (isLog(this)) return row;
    count.statements++;
    if (row) count.rows++;
    return row;
  });
  vi.spyOn(StatementSync.prototype, "all").mockImplementation(function (this: StatementSync, ...args: unknown[]) {
    count.statements++;
    const rows = all!.apply(this, args) as ReturnType<StatementSync["all"]>;
    count.rows += rows.length;
    return rows;
  });
  vi.spyOn(StatementSync.prototype, "iterate").mockImplementation(function (this: StatementSync, ...args: unknown[]) {
    count.statements++;
    const rows = iterate!.apply(this, args) as ReturnType<StatementSync["iterate"]>;
    return (function* () {
      for (const row of rows) {
        count.rows++;
        yield row;
      }
    })() as ReturnType<StatementSync["iterate"]>;
  });
  return count;
}

/** Counts the rows whose JSON a query looks into, which the rows it returns do not show. */
export function countLooks(path: string) {
  const seen = { looks: 0 };
  messageDatabase().function("json_extract", { deterministic: true, varargs: true }, (json, ...paths) => {
    if (paths.includes(path)) seen.looks++;
    // SAFETY: the test's rows hold objects, read by plain dotted paths.
    const value = String(paths[0]).slice(2).split(".").reduce<unknown>((at, key) => (at as Record<string, unknown> | undefined)?.[key], json === null ? undefined : JSON.parse(String(json)));
    return value === undefined || value === null ? null : typeof value === "boolean" ? Number(value) : typeof value === "object" ? JSON.stringify(value) : value as string | number;
  });
  return seen;
}
