import { constants, copyFileSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { startLiveServer } from "../runtime/host.mjs";
import { checkBinary, directory, liveProvider } from "../runtime/live-host.mjs";
import { verify } from "../runtime/release.mjs";
import { startLiveSetup } from "./live.mjs";

function sourceId(path) {
  if (typeof path !== "string" || !/^[A-Za-z]:\\[^:]+$/.test(path) ||
      path !== resolve(path) || basename(path) !== "codex.exe") {
    throw new Error("Expected an absolute Codex source");
  }
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || realpathSync.native(path) !== path) {
    throw new Error("Expected an unlinked Codex source");
  }
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join("/");
}

function blank(page) {
  if (page.isClosed() || page.url() !== "about:blank") throw new Error("Expected a fresh setup page");
}

// Windows x64 with the pinned T3 runtime staged. Use mkdtemp under .omb-scratch with
// prefix t3-live- and a blank page in a fresh isolated Playwright context.
// binaryPath is the canonical absolute path to a separate approved standalone codex.exe.
// Supply an independent lowercase SHA-256 and explicit model. Setup creates a new private
// profile. Close the page to cancel. The parent owns the context, root and server.close().
export async function stageHost({ root, page, binaryPath, sha256, model }) {
  if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error("Expected a SHA-256 pin");
  const provider = { binaryPath: join(root, "tools", sha256, "codex.exe"), model };
  const { tools } = liveProvider(root, provider);
  blank(page);
  const workspace = directory(root, []);
  const source = sourceId(binaryPath);
  await verify(binaryPath, sha256);
  blank(page);
  if (directory(root, []) !== workspace || sourceId(binaryPath) !== source) {
    throw new Error("Codex staging inputs changed");
  }
  mkdirSync(tools, { mode: 0o700 });
  mkdirSync(dirname(provider.binaryPath), { mode: 0o700 });
  copyFileSync(binaryPath, provider.binaryPath, constants.COPYFILE_EXCL);
  checkBinary(tools, provider.binaryPath);

  const setup = await startLiveSetup(root, { provider, sha256 });
  try {
    blank(page);
    await setup.open(page);
    if (await setup.finished !== true) throw new Error("Setup cancelled");
  } finally {
    await setup.close();
  }
  return startLiveServer(root, { provider: setup.profile, browser: true });
}
