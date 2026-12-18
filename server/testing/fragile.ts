import { isDeepStrictEqual } from "node:util";
import { expect, it } from "vitest";

export const fragile = it.skipIf(process.env.OMB_FRAGILE !== "1");

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

export function expectBehavior<T>(id: string, actual: T, expected: T, oldBehavior: T) {
  const message = isDeepStrictEqual(actual, oldBehavior) ? `[known break ${id}]` : undefined;
  expect(actual, message).toEqual(expected);
}
