import { describe, expect, it } from "vitest";
import { evalSlice, sliceBetween, wrapSlice } from "./source-slice.ts";

describe("source-slice test helper", () => {
  it("names the missing identifier and deps list on sync and async ReferenceErrors", async () => {
    const sync = evalSlice<() => void>({}, "return () => missingSync();", "myDeps in sample.test.ts");
    expect(() => sync()).toThrowError('missingSync is not defined — add "missingSync" to myDeps in sample.test.ts');

    const asyncFn = wrapSlice(async () => {
      throw new ReferenceError("missingAsync is not defined");
    }, "myScope in sample.test.ts");
    await expect(asyncFn()).rejects.toThrowError('missingAsync is not defined — add "missingAsync" to myScope in sample.test.ts');
  });

  it("reports a missing slice start or end marker", () => {
    expect(() => sliceBetween("abc", "nope", "c", "sample.test.ts")).toThrowError("Missing slice start in sample.test.ts: nope");
    expect(() => sliceBetween("abc", "a", "nope", "sample.test.ts")).toThrowError("Missing slice end in sample.test.ts: nope");
  });
});
