import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { helperScript } from "./helper-runner.mjs";

for (const local of [true, false]) {
  test(`lost exit receipt leaves promptly and queues only at origin (local=${local})`, { skip: process.platform !== "win32" }, () => {
    const profile = mkdtempSync(join(tmpdir(), "helper-outbox-"));
    try {
      const run = "f".repeat(36);
      const script = [
        "function Invoke-RestMethod { param($Method,$Uri,$Headers,$ContentType,$Body,$TimeoutSec,$MaximumRedirection) $eventName = ($Body | ConvertFrom-Json).event; [Console]::WriteLine($eventName); if ($eventName -eq 'exit') { throw 'offline' } }",
        helperScript(run, [process.execPath, "-e", "process.exit(7)"], profile),
      ].join("\n");
      const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, ORBIT_PANE: "p", ORBIT_BOT: "bot", ORBIT_TEACHER: "bot", ORBIT_MSG_AUTH: "fixture", ORBIT_URL: local ? "http://127.0.0.1:8799" : "http://localhost:40123" };
      const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { env, windowsHide: true, encoding: "utf8", timeout: 4000 });
      assert.equal(result.status, 7, result.stderr);
      assert.deepEqual(result.stdout.trim().split(/\r?\n/).filter(s => s === "start" || s === "exit"), ["start", "exit"]);
      if (local) {
        const dir = join(profile, "mailbox-outbox");
        const files = readdirSync(dir);
        assert.equal(files.length, 1);
        const queued = JSON.parse(readFileSync(join(dir, files[0]), "utf8"));
        assert.deepEqual(queued.payload, { run, event: "exit", code: 7 });
        assert.equal(queued.headers["X-Orbit-Helper"], "1");
      } else assert.deepEqual(readdirSync(profile), []);
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  });
}

for (const code of [0, 7]) {
  test(`registered native fixture reports exit ${code} after start`, { skip: process.platform !== "win32" }, () => {
    const script = [
      "function Invoke-RestMethod { param($Method,$Uri,$Headers,$ContentType,$Body,$TimeoutSec) [Console]::WriteLine($Body) }",
      helperScript("a".repeat(36), [process.execPath, "-e", `process.exit(${code})`]),
    ].join("\n");
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      windowsHide: true, encoding: "utf8", timeout: 10000,
      env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, ORBIT_URL: "http://fixture.invalid", ORBIT_MSG_AUTH: "fixture" },
    });
    assert.equal(result.status, code, result.stderr);
    const receipts = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.deepEqual(receipts.map(r => r.event), ["start", "exit"]);
    assert.equal(receipts[1].code, code);
  });
}
