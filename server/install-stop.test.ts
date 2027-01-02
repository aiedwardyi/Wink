import { spawnSync } from "node:child_process";
import { expect, it, vi } from "vitest";

import { installProvider, stopInstallers } from "./provider-updates.ts";

vi.mock("node:child_process", async (load) => {
  const real = await load<typeof import("node:child_process")>();
  return { ...real, spawnSync: vi.fn(real.spawnSync) };
});

// Windows gives the number of a process that ended to the next program.
it.runIf(process.platform === "win32")("stops no program by number once the installer ended by itself", async () => {
  vi.stubEnv("VITEST", undefined);
  let answer!: (response: Response) => void;
  const asked = new Promise<void>((ask) => {
    vi.stubGlobal("fetch", () => {
      ask();
      return new Promise<Response>((resolve) => { answer = resolve; });
    });
  });
  const failed = installProvider("git", "exit 3", { signal: new AbortController().signal, id: "made-up-id", at: Date.now() }).catch((error) => error);
  await asked;
  vi.mocked(spawnSync).mockClear();
  stopInstallers();
  expect(spawnSync).not.toHaveBeenCalled();
  answer(new Response());
  expect(await failed).toMatchObject({ code: 3 });
}, 60_000);
