import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { mapFiles, mapGit, mapHead } from "./map-git.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const git = vi.hoisted(() => ({ started: 0, running: 0, most: 0 }));
vi.mock("node:child_process", async (load) => {
  const real = await load<typeof import("node:child_process")>();
  const execFile = (...args: unknown[]) => {
    const done = args.pop() as (...result: unknown[]) => void;
    git.started++;
    git.most = Math.max(git.most, ++git.running);
    return (real.execFile as (...args: unknown[]) => unknown)(...args, (...result: unknown[]) => { git.running--; done(...result); });
  };
  return { ...real, execFile };
});

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await removeTempDir(root);
});

function repo() {
  const root = mkdtempSync(join(tmpdir(), "wink-map-git-test-"));
  roots.push(root);
  const run = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { windowsHide: true, encoding: "utf8" }).trim();
  run("init", "-q");
  for (let n = 0; n < 12; n++) writeFileSync(join(root, `f${n}.ts`), `export const n = ${n};\n`);
  run("add", ".");
  run("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "initial");
  Object.assign(git, { started: 0, running: 0, most: 0 });
  return { root, head: run("rev-parse", "HEAD") };
}

it("reads only the selected project on a drive without ownership records", async () => {
  const { root, head } = repo();
  writeFileSync(join(root, "f1.ts"), "export const n = 100;\n");
  vi.stubEnv("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1");
  try {
    expect(await mapHead(root)).toBe(head);
    expect((await mapFiles(root, head)).files.map(file => file.path)).toEqual(["f1.ts"]);
    const other = mkdtempSync(join(tmpdir(), "wink-map-empty-"));
    roots.push(other);
    expect(await mapHead(other)).toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("starts git a few at a time, since each start blocks the server", async () => {
  const { root } = repo();
  const listed = await Promise.all(Array.from({ length: 12 }, (_, n) => mapGit(root, ["ls-files", "--", `f${n}.ts`])));
  expect(listed).toEqual(Array.from({ length: 12 }, (_, n) => `f${n}.ts\n`));
  expect(git.most).toBeLessThanOrEqual(2);
});

it("shares one run between identical reads still waiting", async () => {
  const { root, head } = repo();
  const heads = await Promise.all(Array.from({ length: 10 }, () => mapGit(root, ["rev-parse", "HEAD"])));
  expect(heads.map(text => text.trim())).toEqual(Array(10).fill(head));
  expect(git.started).toBeLessThanOrEqual(3);
});

it("rejects a read git can't start and keeps serving the next", async () => {
  const { root, head } = repo();
  await expect(mapGit(root, ["rev-parse", "HEAD\0"])).rejects.toThrow();
  expect((await mapGit(root, ["rev-parse", "HEAD"])).trim()).toBe(head);
});

it("matches a recorded write spelled in another case on macOS, like Windows", async () => {
  const { root, head } = repo();
  writeFileSync(join(root, "f1.ts"), "export const n = 100;\n");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "darwin" });
  try {
    const { files } = await mapFiles(root, head, undefined, ["F1.ts"]);
    expect(files.map(file => file.path)).toEqual(["f1.ts"]);
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});