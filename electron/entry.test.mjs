import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";

const roots = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

it("requires both child markers and catches child import failures", () => {
  const scratch = path.join(os.tmpdir(), "wink-lv0-host");
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.mkdtempSync(path.join(scratch, "entry-test-"));
  roots.push(root);
  const entry = path.join(root, "entry.mjs");
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  expect(pkg.main).toBe("electron/entry.mjs");
  fs.copyFileSync(new URL("./entry.mjs", import.meta.url), entry);
  fs.copyFileSync(new URL("./pane-reap.mjs", import.meta.url), path.join(root, "pane-reap.mjs"));
  fs.writeFileSync(path.join(root, "main.mjs"), 'process.stdout.write("main");');
  fs.writeFileSync(path.join(root, "verify-child.mjs"), 'process.stdout.write("child");');
  const nonce = "a".repeat(48);
  for (const [args, marker, expected] of [[[], "", "main"], [["--orbit-verify-child"], "", "main"], [[], nonce, "main"], [["--orbit-verify-child"], "bad", "main"], [["--orbit-verify-child"], nonce, "child"]]) {
    const run = spawnSync(process.execPath, [entry, ...args], { env: { ...process.env, ORBIT_VERIFY_CHILD: marker }, encoding: "utf8", windowsHide: true });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(expected);
  }
  fs.writeFileSync(path.join(root, "verify-child.mjs"), 'throw new Error("fixture");');
  expect(spawnSync(process.execPath, [entry, "--orbit-verify-child"], { env: { ...process.env, ORBIT_VERIFY_CHILD: nonce }, windowsHide: true }).status).toBe(70);
});

it.each([
  ["leaves its program folder for the home folder", [], true, process.platform === "win32" ? "home" : "program"],
  ["stays where a developer started it", ["--import", "data:text/javascript,process.defaultApp=true"], true, "program"],
  ["starts all the same without a home folder", [], false, "program"],
])("%s", (_name, flags, homeThere, expected) => {
  const scratch = path.join(os.tmpdir(), "wink-lv0-host");
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(scratch, "entry-test-")));
  roots.push(root);
  const program = path.join(root, "program");
  const home = path.join(root, "home");
  fs.mkdirSync(program);
  if (homeThere) fs.mkdirSync(home);
  for (const name of ["entry.mjs", "pane-reap.mjs"]) fs.copyFileSync(new URL(`./${name}`, import.meta.url), path.join(program, name));
  fs.writeFileSync(path.join(program, "main.mjs"), "process.stdout.write(process.cwd());");
  const run = spawnSync(process.execPath, [...flags, path.join(program, "entry.mjs")], { cwd: program, env: { ...process.env, USERPROFILE: home, HOME: home }, encoding: "utf8", windowsHide: true });
  expect(run.stderr).toBe("");
  expect(run.stdout).toBe(path.join(root, expected));
});
