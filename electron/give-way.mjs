import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs, mkdirSync } from "node:fs";
import { join } from "node:path";

const helper = "give-way.dll";

export function buildGiveWay(dir) {
  const file = join(dir, helper);
  mkdirSync(dir, { recursive: true });
  execFileSync(join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"), [
    "/nologo", "/optimize+", "/target:library", "/out:" + file, join(import.meta.dirname, "resources/give-way.cs"),
  ], { windowsHide: true });
  return file;
}

// PowerShell holds a loaded library open until the shell exits, including through an update.
export async function stageGiveWay(root, source = join(process.defaultApp ? join(import.meta.dirname, "../dist-native") : process.resourcesPath, helper)) {
  const contents = await fs.readFile(source);
  const version = createHash("sha256").update(contents).digest("hex");
  const file = join(root, `give-way-${version}.dll`);
  await fs.mkdir(root, { recursive: true });
  try {
    if ((await fs.readFile(file)).equals(contents)) return file;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmp, contents, { flag: "wx" });
    await fs.rename(tmp, file);
  } finally { await fs.rm(tmp, { force: true }); }
  return file;
}
