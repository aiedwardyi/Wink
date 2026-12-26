import { StatementSync } from "node:sqlite";
import { vi } from "vitest";

/** Counts the rows and statements this thread takes from the database until vi.restoreAllMocks. */
export function countRows(): { rows: number; statements: number } {
  const count = { rows: 0, statements: 0 };
  // SAFETY: the three methods share one argument list; their overloads only split off the named parameters.
  const { get, all, iterate } = StatementSync.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (this: StatementSync, ...args: unknown[]) {
    count.statements++;
    const row = get!.apply(this, args) as ReturnType<StatementSync["get"]>;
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
