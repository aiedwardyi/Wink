// Source-slice test helpers: report which identifier or slice marker is missing and which list to update.
function rethrowMissing(error: ReferenceError, listName: string): never {
  const match = /^([\w$]+) is not defined$/.exec(error.message);
  if (match) throw new ReferenceError(`${match[1]} is not defined — add "${match[1]}" to ${listName}`, { cause: error });
  throw error;
}

export function wrapSlice<Args extends readonly unknown[], Result>(fn: (...args: Args) => Result, listName: string): (...args: Args) => Result {
  return (...args: Args): Result => {
    try {
      const result = fn(...args);
      if (result instanceof Promise) {
        // SAFETY: `result` is already a Promise, so chaining `.catch` preserves its Result type.
        return result.catch((error) => {
          if (error instanceof ReferenceError) rethrowMissing(error, listName);
          throw error;
        }) as Result;
      }
      return result;
    } catch (error) {
      if (error instanceof ReferenceError) rethrowMissing(error, listName);
      throw error;
    }
  };
}

export function evalSlice<T = unknown, Deps extends object = object>(deps: Deps, body: string, listName: string): T {
  try {
    const value = new Function(...Object.keys(deps), body)(...Object.values(deps));
    // SAFETY: `value` is the caller-requested sliced binding; wrapping functions preserves their signature.
    return (value instanceof Function ? wrapSlice(value as (...args: never[]) => T, listName) : value) as T;
  } catch (error) {
    if (error instanceof ReferenceError) rethrowMissing(error, listName);
    throw error;
  }
}

export function sliceBetween(source: string, from: string, to: string, label: string): string {
  const start = source.indexOf(from);
  if (start < 0) throw new Error(`Missing slice start in ${label}: ${from}`);
  const end = source.indexOf(to, start);
  if (end < start) throw new Error(`Missing slice end in ${label}: ${to}`);
  return source.slice(start, end);
}

export function beforeBroadcast(source: string): string {
  const listener = "store.onChange((change) => {";
  return sliceBetween(source.replace(/\r\n/g, "\n"), listener, "\n});\n" + listener + "\n  switch (change.type) {", "server/index.ts").slice(listener.length);
}
