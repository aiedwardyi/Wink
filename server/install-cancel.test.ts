// Whose processes Cancel ends on Windows, read from made-up process lists. No real process is listed or ended.
import { execFile, type ChildProcess } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const tables: string[] = [];
vi.mock("node:child_process", async (load) => {
  const real = await load<typeof import("node:child_process")>();
  return {
    ...real,
    execFile: vi.fn((_command: string, _args: string[], _options: unknown, done: (error: Error | null, stdout: string, stderr: string) => void) => {
      done(null, tables.shift() ?? "", "");
    }),
  };
});

const { endInstaller } = await import("./install-watch.ts");

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const BEGAN = 1_000_000;
beforeEach(() => {
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  // Cancel is pressed one second after the install began.
  vi.useFakeTimers({ toFake: ["Date"], now: BEGAN + 1000 });
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.useRealTimers();
  vi.restoreAllMocks();
  tables.length = 0;
});

const row = (id: number, parent: number, born: number) => `${id} ${parent} ${born} 0`;
const WINK = row(100, 4, 500_000);
const BYSTANDER = row(900, 4, 900_000);
const INSTALLER = row(500, 100, BEGAN + 10);
const DOWNLOAD = row(501, 500, BEGAN + 500);

/** The numbers Cancel ends when Windows lists these processes, one list after the other. */
async function cancel(lists: string[][], { exitCode = null as number | null, denied = 0, times = 1 } = {}) {
  tables.push(...lists.map((rows) => [WINK, BYSTANDER, ...rows].join("\r\n")));
  const child = { pid: 500, exitCode, signalCode: null };
  const ended: number[] = [];
  vi.spyOn(process, "kill").mockImplementation((id) => {
    if (id === denied && times-- > 0) {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    }
    ended.push(id);
    if (id === 500) child.exitCode = 1;
    return true;
  });
  // SAFETY: endInstaller reads only pid, exitCode and signalCode while the process list can be read.
  await endInstaller(child as unknown as ChildProcess, BEGAN, Promise.resolve());
  return [...new Set(ended)].sort();
}

it("ends the installer and what it started, also a child whose parent it just ended, and no program beside it", async () => {
  expect(await cancel([[INSTALLER, DOWNLOAD], [row(502, 501, BEGAN + 900)], []])).toEqual([500, 501, 502]);
});

it("leaves a program that a stranger started under a number the installer had just given back", async () => {
  // Windows gave 501 to a launcher that started 777 and ended before the second list.
  expect(await cancel([[INSTALLER, DOWNLOAD], [row(777, 501, BEGAN + 3000)], []])).toEqual([500, 501]);
});

it("leaves a stranger's program under the number of an installer that had ended by itself", async () => {
  expect(await cancel([[DOWNLOAD], [row(777, 500, BEGAN + 3000)], []], { exitCode: 1 })).toEqual([501]);
});

it("still ends what a process started that could not be ended at first", async () => {
  expect(await cancel([[INSTALLER, DOWNLOAD], [DOWNLOAD, row(502, 501, BEGAN + 3000)], []], { denied: 501 })).toEqual([500, 501, 502]);
});

it.each([
  ["may not be ended", Infinity],
  ["was ended and stays all the same", 0],
])("ends the rest at once, then looks once a second for a program that %s, until it is gone", async (_what, times) => {
  vi.useFakeTimers({ now: BEGAN + 1000 });
  const looks = vi.mocked(execFile).mockClear().mock.calls;
  const done = vi.fn();
  void cancel([[INSTALLER, DOWNLOAD], [DOWNLOAD, row(502, 501, BEGAN + 900)], [DOWNLOAD], [DOWNLOAD], []], { denied: 501, times }).then(done);
  await vi.advanceTimersByTimeAsync(999);
  expect(vi.mocked(process.kill).mock.calls.map(([id]) => id)).toContain(502);
  expect(looks).toHaveLength(3);
  await vi.advanceTimersByTimeAsync(1000);
  expect(looks).toHaveLength(4);
  expect(done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(done).toHaveBeenCalledOnce();
});
