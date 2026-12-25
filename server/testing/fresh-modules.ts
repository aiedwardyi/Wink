import type { Worker } from "node:worker_threads";
import { afterEach, beforeEach, vi } from "vitest";

const threads = new Set<Worker>();
process.on("worker", (worker) => {
  threads.add(worker);
  worker.once("exit", () => threads.delete(worker));
});

/** Vitest keeps every mock of a file for vi.clearAllMocks, and a mock's closure keeps the whole copy of the server it was made with. */
function mockRegistry(): Set<unknown> {
  const walk = vi.spyOn(Set.prototype, "forEach").mockImplementation(() => {});
  vi.clearAllMocks();
  const registry = walk.mock.contexts[0];
  walk.mockRestore();
  if (!(registry instanceof Set)) throw new Error("this Vitest keeps its mocks elsewhere: a test's server copies would stay in memory");
  return registry;
}

const mocks = mockRegistry();
let before = { threads: new Set<Worker>(), mocks: new Set<unknown>() };

beforeEach(() => {
  before = { threads: new Set(threads), mocks: new Set(mocks) };
});

afterEach(async () => {
  for (const mock of mocks) if (!before.mocks.has(mock)) mocks.delete(mock);
  await Promise.all([...threads].filter((worker) => !before.threads.has(worker)).map((worker) => worker.terminate()));
});

/** vi.resetModules() for a test that loads the server again: what the test's copies started ends with the test. */
export function freshModules(): void {
  vi.resetModules();
}
