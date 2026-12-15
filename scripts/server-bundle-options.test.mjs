import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

import { runTestNode } from "../server/testing/harness-auth.ts";
import { packageHook } from "./prepare-chat.mjs";
import { serverBundleOptions } from "./server-bundle-options.mjs";

const relay = fileURLToPath(new URL("../server/phone-relay/", import.meta.url));

describe("server bundle", () => {
  it("loads the lazily imported relay client under Node", async () => {
    const out = mkdtempSync(join(tmpdir(), "wink-bundle-"));
    try {
      await build({ ...serverBundleOptions, entryPoints: [join(relay, "index.ts"), join(relay, "ingress.ts")], outdir: out, logLevel: "silent" });
      for (const file of ["index.js", "ingress.js"]) {
        const href = pathToFileURL(join(out, file)).href;
        const run = await runTestNode(["--input-type=module", "-e", `await import(${JSON.stringify(href)});`]);
        expect(run.status, `${file}: ${run.stderr}`).toBe(0);
      }
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("carries the chat engine's hook as one file", async () => {
    const out = mkdtempSync(join(tmpdir(), "wink-hook-"));
    try {
      const file = join(out, "provider.cjs");
      await packageHook(file);
      const run = await runTestNode(["--require", file, "-e", "0"]);
      expect(run.status, run.stderr).toBe(0);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("loads sibling files with import, which the bundle follows", () => {
    const server = fileURLToPath(new URL("../server/", import.meta.url));
    const files = readdirSync(server, { recursive: true }).filter(file => /\.(?:ts|mjs)$/.test(file) && !/\.test\./.test(file));
    expect(files.length).toBeGreaterThan(100);
    expect(files.filter(file => /createRequire\([^)]*\)\(\s*["']\.{1,2}\//.test(readFileSync(join(server, file), "utf8"))),
      "Use import: the packaged server has no file beside it for createRequire to load").toEqual([]);
  });
});
