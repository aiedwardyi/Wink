import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildGiveWay } from "../electron/give-way.mjs";
import { buildPointAsk } from "../electron/point-ask.mjs";

const root = path.join(import.meta.dirname, "..");
const record = "build/windows-own/built-from.json";
export const OWN_FILES = path.join(root, "build/windows-own/x64");

// The two compilers write the time into the file, so the same source never gives the same bytes twice.
const OWN = {
  "conpty.node": { build: buildConpty, sources: nodePtySources },
  "give-way.dll": { build: buildGiveWay, sources: () => ["electron/resources/give-way.cs"] },
  "point-ask.exe": { build: buildPointAsk, sources: () => ["ask", "area", "picture"].map((part) => `electron/resources/point-${part}.cs`) },
};

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
// Windows checkouts can turn line ends into CRLF.
const text = (base, file) => fs.readFileSync(path.join(base, file), "utf8").replaceAll("\r\n", "\n");

function nodePtySources(base) {
  return fs.readdirSync(path.join(base, "patches")).filter((name) => name.startsWith("node-pty@")).sort().map((name) => `patches/${name}`);
}

function sourceOf(name, base) {
  const parts = OWN[name].sources(base).map((file) => `${file}\n${text(base, file)}`);
  if (name === "conpty.node") parts.push(...text(base, "pnpm-lock.yaml").match(/^ {2}node-pty@\S+:\n {4}resolution: .*$/gm) ?? []);
  return sha256(parts.join("\n"));
}

export function checkOwnFiles(base = root) {
  const built = JSON.parse(text(base, record));
  const stale = Object.keys(OWN).filter((name) => built[name]?.source !== sourceOf(name, base));
  if (stale.length) throw new Error(`${stale.join(", ")}: the source changed and the kept file did not. Run: pnpm build:windows-own`);
  for (const name of Object.keys(OWN)) {
    if (sha256(fs.readFileSync(path.join(base, "build/windows-own/x64", name))) !== built[name].file) {
      throw new Error(`${name}: not the file that ${record} names. Take it back from git, or change its source and run: pnpm build:windows-own`);
    }
  }
}

function buildConpty(dir) {
  const source = fs.realpathSync(path.join(root, "node_modules/node-pty"));
  const { version } = JSON.parse(text(root, "node_modules/electron/package.json"));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "own-conpty-"));
  try {
    // Built in a copy: a build/Release in node_modules wins over the maker's own files.
    fs.cpSync(source, path.join(work, "node-pty"), { recursive: true, filter: (from) => !["build", "prebuilds"].includes(path.relative(source, from)) });
    fs.cpSync(fs.realpathSync(path.join(source, "../node-addon-api")), path.join(work, "node_modules/node-addon-api"), { recursive: true });
    execFileSync(process.execPath, [
      path.join(path.dirname(fs.realpathSync(process.execPath)), "node_modules/npm/node_modules/node-gyp/bin/node-gyp.js"),
      "rebuild", "--arch=x64", `--target=${version}`, "--dist-url=https://electronjs.org/headers",
    ], { cwd: path.join(work, "node-pty"), stdio: "inherit", windowsHide: true });
    fs.copyFileSync(path.join(work, "node-pty/build/Release/conpty.node"), path.join(dir, "conpty.node"));
  } finally { fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === import.meta.filename) {
  const built = JSON.parse(text(root, record));
  for (const name of Object.keys(OWN)) {
    const source = sourceOf(name, root);
    if (built[name]?.source === source) { console.log(`${name}: kept, its source is the same`); continue; }
    OWN[name].build(OWN_FILES);
    built[name] = { source, file: sha256(fs.readFileSync(path.join(OWN_FILES, name))) };
    fs.writeFileSync(path.join(root, record), JSON.stringify(built, null, 2) + "\n");
    console.log(`${name}: built`);
  }
}
