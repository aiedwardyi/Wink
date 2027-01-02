import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { expect, it } from "vitest";

import { runTestNode } from "./testing/harness-auth.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

it("a test server never starts a container engine in its fixture home", async () => {
  const home = createFixtureHome("omb-engine-guard-");
  try {
    const bin = join(home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "podman"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(bin, "podman.cmd"), "@exit /b 0\r\n");
    const env: NodeJS.ProcessEnv = { PATH: [bin, process.env.PATH].join(delimiter), HOME: home, USERPROFILE: home };
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    const module = JSON.stringify(new URL("./container-computer.ts", import.meta.url).href);
    const out = await runTestNode(
      ["--input-type=module", "-e", `const vm = await import(${module}); console.log(JSON.stringify(await vm.containerRuntimeStatus()));`],
      { env },
    );
    expect(out.stdout.trim()).toBe(JSON.stringify({ runtime: null, available: [], daemonUp: false }));
  } finally {
    removeTestData(home);
  }
});
