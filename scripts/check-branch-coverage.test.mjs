import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";

const script = fileURLToPath(new URL("./check-branch-coverage.mjs", import.meta.url));

function repo() {
  const cwd = mkdtempSync(join(tmpdir(), "branches-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }));
  const git = (...args) => execFileSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=Wink", "-c", "user.email=local", ...args],
    { cwd, encoding: "utf8", windowsHide: true }).trim();
  const put = (file, content) => writeFileSync(join(cwd, file), content + "\n");
  function commit(message) {
    git("add", "-A");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  }
  git("init", "-q", "-b", "build");
  put("menu.ts", "old\na\nb\nc\nd");
  const base = commit("menu");
  git("switch", "-qc", "fix/menu");
  put("menu.ts", "new\na\nb\nc\nd");
  put("menu.test.ts", "check menu");
  const fix = commit("update the menu");
  const check = (...refs) => spawnSync(process.execPath, [script, "build", ...refs], { cwd, encoding: "utf8", windowsHide: true });
  return { git, put, commit, check, base, fix };
}

it("points to an unjoined change and its test even with the finished branch checked out", () => {
  const { check, fix } = repo();
  const result = check("fix/menu");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("fix/menu " + fix.slice(0, 9));
  expect(result.stderr).toContain("menu.ts");
  expect(result.stderr).toContain("menu.test.ts");
});

it("accepts a squash in the requested build with unrelated local edits", () => {
  const { git, put, commit, check } = repo();
  git("switch", "-q", "build");
  git("restore", "--source=fix/menu", "--", "menu.ts", "menu.test.ts");
  put("other.ts", "extra");
  commit("join the menu with other changes");
  put("menu.ts", "old");
  expect(check("fix/menu").status).toBe(0);
});

it("recognizes the patch after a separate edit in the same file", () => {
  const { git, put, commit, check } = repo();
  git("switch", "-q", "build");
  put("menu.ts", "new\na\nb\nc\nextra");
  put("menu.test.ts", "check menu");
  commit("join the menu and add a footer");
  expect(check("fix/menu").status).toBe(0);
});

it("flags a change undone after a merge even when its test survives", () => {
  const { git, put, commit, check, base, fix } = repo();
  git("switch", "-q", "build");
  git("merge", "--ff-only", "-q", "fix/menu");
  expect(check("fix/menu").status).toBe(0);
  put("menu.ts", "old\na\nb\nc\nd");
  commit("restore the old menu");
  expect(check("fix/menu").stderr).toContain(fix.slice(0, 9));
  git("switch", "-q", "fix/menu");
  put("other.ts", "extra");
  const next = commit("add another change");
  const result = check(base + "..fix/menu");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("fix/menu " + fix.slice(0, 9));
  expect(result.stderr).toContain("menu.ts");
  expect(result.stderr).toContain("menu.test.ts");
  expect(result.stderr).toContain(next.slice(0, 9));
});
