import proc, { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { expect, it } from "vitest";

import { readAntigravitySignedInAt } from "./drivers/antigravity-auth.ts";
import { antigravityFileStore, trackAntigravityHome } from "./drivers/antigravity-home.ts";
import { createFixtureHome } from "./testing/test-home.ts";
import { readAntigravityQuota } from "./usage-refresh.ts";

it("keeps the first account's working legacy listener available with an idle extra and no extra workers", async () => {
  const env = { HOME: createFixtureHome("first-") };
  const first = new Set<ChildProcess>();
  const untrack = trackAntigravityHome(env, first);
  const reply = JSON.parse(readFileSync(new URL("./testing/fixtures/agy-usage-live.jsonl", import.meta.url), "utf8").split("\n")[0]!).command.data;
  const listener = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(reply));
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Server.address() also supports named pipes.
  if (!address || typeof address === "string") throw Error("Missing listener");
  const original = proc.execFile;
  let stopExtra = () => {};
  try {
    // SAFETY: The quota probe uses only the four-argument overload of execFile.
    proc.execFile = ((file: string, _args: readonly string[] | null | undefined, _opts: proc.ExecFileOptions | null | undefined,
      done: (error: Error | null, stdout: string) => void) => {
      if (file === "tasklist") return done(null, '"agy.exe","999001","Console","1","100 K"');
      if (file === "netstat") return done(null, " TCP  127.0.0.1:" + address.port + "  0.0.0.0:0  LISTENING  999001");
      throw Error("unexpected command");
    }) as typeof proc.execFile;
    syncBuiltinESMExports();
    const read = () => readAntigravityQuota("agy", env, { usage: async () => { throw Error("refresh"); } })
      .then(data => JSON.stringify(data) === JSON.stringify(reply) ? "first" : "other", () => "unavailable");
    const before = await read();
    stopExtra = trackAntigravityHome({ HOME: createFixtureHome("idle-"), AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" }, new Set());
    const idle = await read();
    first.add(Object.assign(new ChildProcess(), { pid: 999001 }));
    const tracked = await read();
    expect({ before, idle, tracked }).toEqual({ before: "first", idle: "first", tracked: "first" });
  } finally {
    proc.execFile = original;
    syncBuiltinESMExports();
    stopExtra();
    untrack();
    listener.closeAllConnections();
    await new Promise<void>(resolve => listener.close(() => resolve()));
  }
});

it("a new sign-in event in an older open log cannot validate a pre-retry email from a different log", async () => {
  const home = createFixtureHome("retry-");
  const folder = join(home, ".gemini", "antigravity-cli", "log");
  mkdirSync(folder, { recursive: true });
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = (d: Date) => pad(d.getMonth() + 1) + pad(d.getDate());
  const time = (d: Date, sep: string) => [d.getHours(), d.getMinutes(), d.getSeconds()].map(pad).join(sep);
  const log = (d: Date) => join(folder, "cli-" + d.getFullYear() + date(d) + "_" + time(d, "") + ".log");
  const event = (d: Date, name: string) => "I" + date(d) + " " + time(d, ":") +
    ".000 261 server_oauth.go:221] applyAuthResult: email=" + name + "@example.test, authMethod=consumer, quotaProject=\n";
  const retry = Date.now() - 30_000;
  const oldest = log(new Date(retry - 30 * 60_000));
  writeFileSync(oldest, "started\n");
  for (let i = 20; i > 0; i--) {
    const at = new Date(retry - i * 60_000);
    writeFileSync(log(at), event(at, "old"));
  }
  const store = antigravityFileStore(home);
  expect(store.cachedAccount()).toBe("old@example.test");
  store.markSignedIn(retry);
  expect(antigravityFileStore(home).cachedAccount()).toBeUndefined();
  const current = new Date(retry + 10_000);
  writeFileSync(oldest, event(current, "current"), { flag: "a" });
  expect(readAntigravitySignedInAt({ HOME: home })).toBeGreaterThan(retry);
  const unavailable = join(home, "offline.cjs");
  writeFileSync(unavailable, "process.exit(1)");
  const restarted = antigravityFileStore(home);
  const account = await restarted.currentAccount('"' + process.execPath + '" "' + unavailable + '"',
    { HOME: home, USERPROFILE: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" }, true);
  expect(account).not.toBe("old@example.test");
});

it.runIf(process.platform === "win32")("a read-only sign-in timestamp cannot silently revive the older login after a successful Retry", async () => {
  const home = createFixtureHome("readonly-");
  const dir = join(home, ".gemini", "antigravity-cli");
  mkdirSync(join(dir, "log"), { recursive: true });
  writeFileSync(join(dir, "antigravity-oauth-token"), "new-token");
  writeFileSync(join(dir, "log", "cli-20261119_100000.log"),
    "I1119 10:47:13.5 261 server_oauth.go:221] applyAuthResult: email=old@example.test, authMethod=consumer, quotaProject=\n");
  const boundary = join(home, "gemini-signed-in");
  writeFileSync(boundary, new Date(0).toISOString() + "\n");
  const cli = join(home, "status.cjs");
  const command = '"' + process.execPath + '" "' + cli + '"';
  const env = { HOME: home, USERPROFILE: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" };
  writeFileSync(cli, 'console.log("Signed in as current@example.test (consumer).")');
  const store = antigravityFileStore(home);
  chmodSync(boundary, 0o400);
  try {
    store.markSignedIn();
    expect(await store.currentAccount(command, env, true)).toBe("current@example.test");
    expect(store.cachedAccount()).toBe("current@example.test");
  } finally {
    chmodSync(boundary, 0o600);
  }
  writeFileSync(cli, "process.exit(1)");
  expect(await antigravityFileStore(home).currentAccount(command, env, true)).not.toBe("old@example.test");
});
