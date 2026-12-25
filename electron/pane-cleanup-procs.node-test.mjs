import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { processInUse } from "./pane-cleanup-procs.mjs";

const root = "/workers/저장 space";
const escaped = "/workers/\\xec\\xa0\\x80\\xec\\x9e\\xa5 space";
const inspect = (output, folder = root) => processInUse([folder], { platform: "darwin", run: async () => output });

test.beforeEach((t) => {
  const realpath = fsp.realpath;
  t.mock.method(fsp, "realpath", (file) => file.startsWith("/workers/") || file === "/line\nbreak" ? Promise.resolve(file) : realpath(file));
});

for (const [description, name] of [
  ["raw", root], ["escaped", escaped], ["decomposed", root.normalize("NFD")],
]) {
  test("Mac cwd and open file with a " + description + " Korean name", async () => {
    assert.equal(await inspect("p10\0\nfcwd\0tDIR\0n" + name + "\0\n"), "inUse");
    assert.equal(await inspect("p10\0\nf4\0tREG\0n" + name + "/my draft\0\n"), "inUse");
  });
}

test("a name can follow a record separator and contain a newline", async () => {
  assert.equal(await inspect("p1\0\nn/elsewhere\0\np2\0\nn/line\nbreak/file\0\n", "/line\nbreak"), "inUse");
});

test("literal escape text in a filename is preserved", async () => {
  assert.equal(await inspect("n" + escaped + "\0", escaped), "inUse");
});

test("complete unrelated paths and non-file descriptors allow an idle folder", async () => {
  assert.equal(await inspect("p9\0\nfcwd\0tDIR\0n" + escaped + "-other\0\nf5\0tIPv4\0n*:22\0\nf6\0tPIPE\0\n"), null);
});

test("a cached scan only reports files already open at inspection", async () => {
  let name = root + "-other";
  const run = async () => "p1\0\nf4\0tREG\0n" + name + "/open\0\n";
  const context = {};
  assert.equal(await processInUse([root], { context, run, platform: "linux" }), null);
  name = root;
  assert.equal(await processInUse([root], { context, run, platform: "linux" }), null);
  assert.equal(await processInUse([root], { run, platform: "linux" }), "inUse");
});

for (const [description, output] of [
  ["empty output without a no-match status", ""],
  ["obscured cwd", "p9\0\nfcwd\0tDIR\0n???\0\n"],
  ["missing regular file name", "p9\0\nf3\0tREG\0\nf4\0tREG\0n/elsewhere\0\n"],
  ["empty name", "p9\0\nf3\0n\0\n"],
  ["process without files", "p9\0\n"],
  ["unterminated field", "n/elsewhere\0\nn/work"],
  ["record separator alone", "\n"],
  ["escaped NUL", "n/workers/\\x00\0"],
  ["truncated escape", "n/workers/\\xe\0"],
  ["invalid UTF-8 escape", "n/workers/\\xec\0"],
  ["lossy output", "n/workers/\ufffd\0"],
]) {
  test("incomplete process evidence keeps the folder: " + description, async () => {
    assert.equal(await inspect(output), "unknown");
  });
}

test("a physical open file keeps a checkout under a symlink", async (t) => {
  const home = fs.mkdtempSync(path.join(process.env.ORBIT_SCRATCH || os.tmpdir(), "pane-procs-"));
  const real = path.join(home, "real");
  const alias = path.join(home, "alias");
  const folder = path.join(real, "checkout");
  const file = path.join(folder, "draft");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(file, "");
  fs.symlinkSync(real, alias, "junction");
  t.after(() => {
    fs.unlinkSync(alias);
    fs.unlinkSync(file);
    fs.rmdirSync(folder);
    fs.rmdirSync(real);
    fs.rmdirSync(home);
  });
  assert.equal(await inspect("n" + fs.realpathSync.native(file) + "\0", path.join(alias, "checkout")), "inUse");
});

for (const source of ["cwd", "fd/5", "idle", "obscured", "unreadable", "empty"]) {
  test("Linux procfs with a missing lsof: " + source, async (t) => {
    const run = async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); };
    t.mock.method(fsp, "readdir", async (dir) => {
      if (dir === "/proc") return source === "empty" ? [] : ["self", "32"];
      assert.equal(dir, "/proc/32/fd");
      return ["5", "6"];
    });
    t.mock.method(fsp, "readlink", async (file) => {
      if (file === "/proc/32/" + source) return root + "/draft";
      if (source === "unreadable") throw Object.assign(new Error("denied"), { code: "EPERM" });
      if (source === "obscured") return "???";
      if (file.endsWith("/6")) return "anon_inode:inotify";
      return file.endsWith("/cwd") ? root + "-other" : "pipe:[5]";
    });
    const expected = source === "idle" ? null : ["cwd", "fd/5"].includes(source) ? "inUse" : "unknown";
    assert.equal(await processInUse([root], { platform: "linux", run }), expected);
  });
}
