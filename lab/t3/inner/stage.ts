import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Reviewed runtime 3525d325. Normalize checkout line endings, then pin the exact input to the fixture.
const reviewed = {
  "host.mjs": "8f0d8cf7d2c8adbf9b2663d49418452b07cdeb7d0f1dd2544cbc33297ce95948",
  "guard.cjs": "78814ddc3b0c5f3b1f8f6db5025d2b2858d3f516b3ebdf93bef1de5ee52e5089",
  "release.mjs": "11b7651a69dc993a874b7e6ad2587026670a8cecc1ac114fe00e770eb7f383e4",
  "session.mjs": "1b34f66f0d045668c7afe0d1266df044bd066c6806ade0a33d859498a834e03d",
  "codex.mjs": "a0560161e30e68595201fc01d1732fe661ee8955d3a34111be69c4cef78f2bf0",
  "acp.mjs": "df31806f1d9ad119e077fa1c4bea96a1f439ee327e4a9f8a3a06b3eb3499a276",
};
const archiveHash = "44af39d648fccec3ae5a5c9163d527432052812bd8025c774202f0db70012219";
const licenseHash = "935d8f2af0c703f9c39517ee57cc4930b19d02d533be930b63f0e82f93614b43";

async function verify(file: string, expected: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  assert.equal(hash.digest("hex"), expected, "Unrecognized release file");
}

// The original host issues MCP and observer credentials only. Keep this change in the disposable copy.
function browserSession(source: string) {
  return source.replace("  const server = run(", `  const browser = await issue("--subject", "wink-chat", "--scope", "orchestration:operate")
    .catch(async error => { try { await revoke(client); } finally { await revoke(observer); } throw error; });
  const server = run(`)
    .replace("        await revoke(client);", "        try { await revoke(browser); } finally { await revoke(client); }")
    .replace("return { origin, token:", "return { origin, browserToken: browser.token, token:");
}

// Additional isolation. No LAN addresses for T3's remote target discovery and no OS identity.
const privacy = `
const os = require("node:os");
os.networkInterfaces = () => ({});
os.hostname = () => "trial.invalid";
os.userInfo = () => ({ username: "trial", homedir: root, shell: null, uid: -1, gid: -1 });
syncBuiltinESMExports();`;

export async function stageHost(source: string, home: string) {
  const stage = join(home, "fixture");
  await mkdir(stage);
  const modules = join(stage, "lab/t3/runtime");
  const files = join(stage, ".omb-scratch");
  await mkdir(modules, { recursive: true });
  await mkdir(files);
  for (const [name, digest] of Object.entries(reviewed)) {
    let body = (await readFile(join(source, "lab/t3/runtime", name), "utf8")).replaceAll("\r\n", "\n");
    assert.equal(createHash("sha256").update(body).digest("hex"), digest, "Unreviewed " + name);
    if (name === "guard.cjs") body += privacy;
    if (name === "host.mjs") body = browserSession(body);
    await writeFile(join(modules, name), body, { flag: "wx" });
  }
  const load = (name: string) => import(pathToFileURL(join(modules, name)).href);
  const { name, verifyExecutable } = await load("release.mjs");
  const archive = join(files, name + ".zip");
  await copyFile(join(source, ".omb-scratch", name + ".zip"), archive);
  await verify(archive, archiveHash);
  const tar = join(process.env.SystemRoot!, "System32/tar.exe");
  execFileSync(tar, ["-xf", archive, "-C", files], { windowsHide: true, timeout: 90000 });
  await verifyExecutable();
  const license = join(files, name, "LICENSE");
  await copyFile(join(source, ".omb-scratch", name, "LICENSE"), license);
  await verify(license, licenseHash);
  const { startServer } = await load("host.mjs");
  const { session } = await load("session.mjs");
  return { startServer, session };
}
