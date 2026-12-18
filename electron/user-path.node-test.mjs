import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { ADD_USER_PATH } from "./user-path.mjs";

const quote = (value) => value === null ? "$null" : `'${value.replaceAll("'", "''")}'`;

// A fake registry layer: the real HKCU Environment key is never read or written here.
function add(user, machine, dir) {
  const script = `${ADD_USER_PATH}
$global:writes = @(); $global:broadcasts = 0
$layer = @{ Read = { ${quote(user)} }; Machine = { ${quote(machine)} }; Write = { param($value) $global:writes += $value }; Broadcast = { $global:broadcasts++ } }
$added = Add-WinkUserPath ${quote(dir)} $layer
[pscustomobject]@{ added = $added; writes = $global:writes -join '|'; broadcasts = $global:broadcasts } | ConvertTo-Json -Compress`;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    encoding: "utf8", windowsHide: true, timeout: 30000, env: { ...process.env, USERPROFILE: "C:\\Users\\fresh" },
  });
  assert.ifError(result.error);
  return JSON.parse(result.stdout);
}

const skip = process.platform !== "win32";
const bin = "C:\\Users\\fresh\\.local\\bin";
const windowsApps = "%USERPROFILE%\\AppData\\Local\\Microsoft\\WindowsApps";

test("appends the folder and keeps every existing entry as written", { skip }, () => {
  assert.deepEqual(add(`${windowsApps};D:\\tools;`, "C:\\Windows\\System32", bin), { added: true, writes: `${windowsApps};D:\\tools;${bin}`, broadcasts: 1 });
});

test("starts a user PATH that does not exist yet", { skip }, () => {
  assert.deepEqual(add(null, "", bin), { added: true, writes: bin, broadcasts: 1 });
});

for (const [name, user, machine] of [
  ["already there in another case with a trailing slash", `${windowsApps};C:\\USERS\\FRESH\\.LOCAL\\BIN\\`, ""],
  ["already there through %USERPROFILE%", `%USERPROFILE%\\.local\\bin;${windowsApps}`, ""],
  ["already on the machine PATH", windowsApps, `C:\\Windows;${bin}`],
]) {
  test(`leaves the user PATH alone when the folder is ${name}`, { skip }, () => {
    assert.deepEqual(add(user, machine, bin), { added: false, writes: "", broadcasts: 0 });
  });
}

test("does not mistake a longer folder for the same one", { skip }, () => {
  assert.deepEqual(add(`${bin}2`, "", bin), { added: true, writes: `${bin}2;${bin}`, broadcasts: 1 });
});
