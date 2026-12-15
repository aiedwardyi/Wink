import assert from "node:assert/strict";
import { link, mkdir, readFile, rename, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { prepareProfile } from "../setup/isolated/profile.mjs";
import { checkBinary, checkHome, config } from "./live-host.mjs";
import { fixture, fresh } from "./profile-fixture.mjs";

const signal = new AbortController().signal;
const uuid = "00000000-0000-4000-8000-000000000001";
const day = "sessions/2000/01/02";
const rollout = day + "/rollout-2000-01-02T03-04-05-" + uuid;

async function trial(t) {
  const input = await fixture(t);
  await input.stage();
  const spawn = t.mock.fn(() => "child");
  const profile = await prepareProfile(input.root, input, { spawn });
  const path = name => join(profile.homePath, name);
  await mkdir(path("state"));
  await writeFile(path("state/state_5.sqlite"), "");
  return { profile, spawn, path };
}

for (const name of ["auth.lock", ".sqlite-maintenance.lock", "models_cache.json",
  "models_cache.wink_setup.json", "models_cache.T3 Code.json", "sessions", "tmp"]) {
  test("verified profile tolerates private " + name, async t => {
    const { profile, path } = await trial(t);
    await writeFile(path("auth.json"), "{}");
    if (name === "sessions" || name === "tmp") await mkdir(path(name));
    else await writeFile(path(name), name.endsWith(".json") ? "{}" : "");
    const before = await stat(path(name), { bigint: true });
    assert.equal(profile.check({ login: true }), true);
    assert.equal(profile.prepareHost(), profile.live);
    assert.equal((await stat(path(name), { bigint: true })).ino, before.ino);
  });
}

test("probes, login, handoff and repeated provider starts share one checked home", async t => {
  const { profile, path, spawn } = await trial(t);
  assert.equal(await profile.launch(signal, false), "child");
  await writeFile(path("auth.lock"), "");
  await writeFile(path("models_cache.wink_setup.json"), "{}");
  await mkdir(path("tmp"));
  assert.equal(await profile.launch(signal, true), "child");
  assert.throws(() => profile.prepareHost(), /profile/);
  await writeFile(path("auth.json"), "{}");
  profile.check({ login: true });
  assert.equal(await profile.launch(signal, false), "child");
  assert.equal(spawn.mock.callCount(), 3);
  for (const { arguments: [binary, args, options] } of spawn.mock.calls) {
    assert.equal(binary, profile.provider.binaryPath);
    assert.deepEqual(args, ["app-server"]);
    assert.equal(options.env.CODEX_HOME, profile.homePath);
    assert.equal(options.env.CODEX_SQLITE_HOME, path("state"));
  }

  const { tools, binaryPath } = profile.prepareHost();
  for (const dir of ["work", "bin", "t3", "t3/userdata"]) await mkdir(join(profile.home, dir));
  profile.check({ starting: true });
  const child = t.mock.fn();
  function guardedSpawn() {
    checkBinary(tools, binaryPath);
    checkHome(profile.homePath);
    child();
  }
  guardedSpawn();
  await mkdir(path(day), { recursive: true });
  await writeFile(path(rollout + ".jsonl"), "{}\n");
  await writeFile(path(rollout + "_" + uuid + ".jsonl"), "{}\n");
  await writeFile(path("models_cache.json"), "{}");
  await writeFile(path("state/state_5.sqlite-wal"), "");
  await writeFile(path("state/state_5.sqlite-shm"), "");
  await writeFile(path("state/.sqlite-maintenance.lock"), "");
  guardedSpawn();
  await writeFile(path("models_cache.json"), '{"models":[]}');
  guardedSpawn();
  await writeFile(path(day + "/AGENTS.md"), "");
  assert.throws(guardedSpawn, /provider/);
  assert.equal(child.mock.callCount(), 3);
  assert.equal(await readFile(path("config.toml"), "utf8"), config);
});

test("probes refuse unsafe files, controls and unexpected directories", async t => {
  const { profile, path, spawn } = await trial(t);
  await mkdir(path(day), { recursive: true });
  await mkdir(path("tmp"));
  for (const name of ["AGENTS.md", ".env", "hooks.json", "config.json", "auth.lock.cmd",
    "models_cache..json", "models_cache.a.b.json", "models_cache.-flag.json", "models_cache.a.exe",
    "state/AGENTS.md", "state/tool.exe", "state/extra.toml", "tmp/run.cmd", day + "/other.jsonl",
    rollout + ".jsonl.exe", rollout + ".jsonl.gz", "sessions/rollout.jsonl",
    rollout.replace("-02T", "-03T") + ".jsonl"]) {
    await writeFile(path(name), "");
    try {
      await assert.rejects(profile.launch(signal, false), /provider/, name);
    } finally {
      await unlink(path(name));
    }
  }
  assert.equal(spawn.mock.callCount(), 0);
  assert.equal(profile.check(), true);
});

for (const name of ["auth.lock", "models_cache.json", "models_cache.wink_setup.json", "state/state_5.sqlite-wal",
  "plugins", "skills", "shell_snapshots", ".tmp", "tmp/bin", "sessions/other", day + "/nested", rollout + ".jsonl"]) {
  test("refuses a directory at " + name, async t => {
    const { profile, path } = await trial(t);
    await mkdir(path(name), { recursive: true });
    assert.throws(() => profile.check(), /provider/);
  });
}

test("refuses regular files and junctions in place of session and temporary directories", async t => {
  const { profile, path } = await trial(t);
  const other = await fresh(t);
  for (const name of ["tmp", "sessions", "sessions/2000", "sessions/2000/01", day]) {
    for (const create of [entry => writeFile(entry, ""), entry => symlink(other, entry, "junction")]) {
      await create(path(name));
      try {
        assert.throws(() => profile.check(), /provider/, name);
      } finally {
        await unlink(path(name));
      }
    }
    await mkdir(path(name));
  }
  assert.equal(profile.check(), true);
});

test("refuses hard links at all accepted depths", async t => {
  const { profile, path } = await trial(t);
  const source = join(await fresh(t), "data");
  await writeFile(source, "");
  await mkdir(path(day), { recursive: true });
  for (const name of ["auth.json", "auth.lock", ".sqlite-maintenance.lock", "models_cache.json",
    "models_cache.wink_setup.json", "state/state_5.sqlite-shm", rollout + ".jsonl"]) {
    await link(source, path(name));
    try {
      assert.throws(() => profile.check(), /provider/, name);
    } finally {
      await unlink(path(name));
    }
  }
  assert.equal(profile.check(), true);
});

test("a lock cannot authorize inherited auth or a reused home", async t => {
  const { profile, path, spawn } = await trial(t);
  await writeFile(path("auth.lock"), "");
  await writeFile(path("auth.json"), "{}");
  await assert.rejects(profile.launch(signal, false), /profile/);
  assert.equal(spawn.mock.callCount(), 0);
  const input = await fixture(t);
  await mkdir(join(input.root, "home/codex"), { recursive: true });
  await writeFile(join(input.root, "home/codex/auth.lock"), "");
  await assert.rejects(prepareProfile(input.root, input, { spawn }), /provider/);
});

for (const name of ["auth.json", "config.toml", "binary"]) {
  test("metadata cannot mask a same-content replacement of " + name, async t => {
    const { profile, path, spawn } = await trial(t);
    await writeFile(path("auth.lock"), "");
    await writeFile(path("auth.json"), "{}");
    profile.check({ login: true });
    const target = name === "binary" ? profile.provider.binaryPath : path(name);
    const original = join(await fresh(t), "original");
    await rename(target, original);
    await writeFile(target, await readFile(original));
    assert.throws(() => profile.prepareHost(), /profile/);
    await assert.rejects(profile.launch(signal, false), /profile/);
    assert.equal(spawn.mock.callCount(), 0);
  });
}
