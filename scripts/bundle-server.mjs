// Bundle each harness-server entry point into a self-contained ESM file.
//
// Why this exists: the packaged app ships ZERO node_modules (see the files:
// exclusion in electron-builder.yml), so anything the server imports by bare
// specifier has to be inlined — `tsc` only transpiles, it leaves
// `import { z } from "zod"` verbatim and the packaged server dies at startup
// with ERR_MODULE_NOT_FOUND. That shipped once, in 0.1.24.
//
// Bundling every entry point rather than only index.ts is deliberate: the
// proxies are spawned as their own processes and today import nothing from
// node_modules, but nothing stops the next one from doing so, and the failure
// is invisible until a packaged build is actually launched.
//
// Entry points must keep their exact relative paths under dist-server — the
// server locates each proxy by path (server/index.ts:108,
// container-computer.ts:773, drivers/acp/core.ts:43), preferring the .ts in
// dev and falling back to the sibling .js in the packaged tree. outbase keeps
// drivers/ nested; import.meta.url still resolves to the same location, so
// that lookup is unaffected.
import { build } from "esbuild";
import { execFile } from "node:child_process";
import { copyFileSync, readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { serverBundleOptions } from "./server-bundle-options.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const server = join(root, "server");

// Every file run as its own process. Keep in sync with the spawn sites above.
const ENTRY_POINTS = [
  "index.ts",
  // The packaged smoke probe imports this manifest directly. Importing the
  // shared avatar contract widens TypeScript's inferred emit root to the repo,
  // so tsc may place its copy under dist-server/server/. Bundle an explicit
  // root sibling to keep the packaged runtime contract stable. The Linux
  // package smoke probe also imports local-computer.js directly.
  "proxy-paths.ts",
  "local-computer.ts",
  "thread-sync-v2.ts",
  "thread-sync-v2-worker.ts",
  "backup-worker.ts",
  "boot-reads-worker.ts",
  "history-worker.ts",
  "cold-thread-worker.ts",
  "folder-check-worker.ts",
  "web-read-pdf-worker.ts",
  "shared-files-worker.ts",
  "computer-proxy.ts",
  "container-mcp.ts",
  "vps-container-mcp.ts",
  "permission-proxy.ts",
  "connector-proxy.ts",
  "drivers/agents-proxy.ts",
  "drivers/dweb-proxy.ts",
  "drivers/phone-proxy.ts",
  "drivers/terminal-proxy.ts",
  "drivers/antigravity-auth-cli.ts",
];

await build({
  ...serverBundleOptions,
  entryPoints: ENTRY_POINTS.map((entry) => join(server, entry)),
  outbase: server,
  outdir: join(root, "dist-server"),
  // Written after tsc, replacing its output for these entry points.
  allowOverwrite: true,
  logLevel: "info",
});

// Thin packaged entry: listen first, then dynamically import the fat
// harness. Must stay a sibling of index.js and must NOT bundle index, or
// health waits on the 1.7mb parse again.
await build({
  ...serverBundleOptions,
  entryPoints: [join(server, "packaged-boot.ts")],
  outfile: join(root, "dist-server", "packaged-boot.js"),
  external: ["./index.js"],
  allowOverwrite: true,
  logLevel: "info",
});

// External MCP clients launch this as an independent stdio process. Keep its
// source under scripts for a pleasant checkout command (`pnpm mcp`), but ship
// the bundled output beside the packaged harness so release users do not need
// the repository, TypeScript, pnpm, or node_modules.
await build({
  ...serverBundleOptions,
  entryPoints: [join(root, "scripts", "mcp-server.ts")],
  outfile: join(root, "dist-server", "mcp-server.js"),
  allowOverwrite: true,
  logLevel: "info",
});

const dist = join(root, "dist-server");
for (const page of ["star-hop.html", "universe.html"]) copyFileSync(join(server, page), join(dist, page));
// Keep the encoder replaceable and reuse the speech gate's WebAssembly binary.
const reading = join(dist, "tts", "local");
await build({
  ...serverBundleOptions,
  entryPoints: [join(server, "tts/local/worker.ts")],
  outfile: join(reading, "worker.js"),
  allowOverwrite: true,
  plugins: [{
    name: "reading-libraries",
    setup(builder) {
      builder.onResolve({ filter: /^(@breezystack\/lamejs|onnxruntime-web|onnxruntime-node)$/ }, ({ path }) => ({
        path: path === "onnxruntime-web" ? "./ort.node.min.mjs"
          : path === "onnxruntime-node" ? "./ort-native/dist/index.cjs"
          : "./lamejs.mjs",
        external: true,
      }));
    },
  }],
});
await build({
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  entryPoints: [join(root, "node_modules/onnxruntime-node/dist/index.js")],
  outfile: join(reading, "ort-native/dist/index.cjs"),
  allowOverwrite: true,
  external: ["../bin/*"],
});
const runtime = join(root, "node_modules/onnxruntime-web/dist");
await build({
  ...serverBundleOptions,
  entryPoints: [join(runtime, "ort.node.min.mjs")],
  outfile: join(reading, "ort.node.min.mjs"),
});
copyFileSync(join(runtime, "ort-wasm-simd-threaded.mjs"), join(reading, "ort-wasm-simd-threaded.mjs"));
copyFileSync(join(root, "node_modules/@breezystack/lamejs/dist/lamejs.js"), join(reading, "lamejs.mjs"));
// The quick helper's PreToolUse hook is run by path (drivers/claude-fork.ts), never imported, so no bundle carries it.
copyFileSync(join(server, "drivers", "side-hook.cjs"), join(dist, "drivers", "side-hook.cjs"));

// A bundle that declares its own top-level `require` collides with the banner,
// and that only shows when the file is parsed, so parse every file now.
const unchecked = readdirSync(dist, { recursive: true }).filter((file) => /\.c?js$/.test(file));
const check = promisify(execFile);
await Promise.all(
  Array.from({ length: availableParallelism() }, async () => {
    for (let file = unchecked.pop(); file; file = unchecked.pop()) await check(process.execPath, ["--check", join(dist, file)], { windowsHide: true });
  }),
);
