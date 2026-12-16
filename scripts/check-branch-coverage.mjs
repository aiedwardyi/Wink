import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCheck, testFile } from "./repo-check.mjs";

const options = { maxBuffer: 64 * 1024 * 1024 };
const git = (...args) => execFileSync("git", args, { ...options, windowsHide: true }).toString().trimEnd();
const resolve = ref => git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").trim();

function changes(build, ref) {
  const [base, name] = ref.includes("..") ? ref.split("..") : [null, ref];
  const tip = resolve(name);
  const commits = git("rev-list", (base ? resolve(base) : build) + ".." + tip, "--").split("\n").filter(Boolean);
  // A merged tip can still have been undone. Supply base..branch to check earlier commits too.
  if (!base && !commits.length) commits.push(tip);
  return { name, commits };
}

function review(sha, env) {
  const show = ["show", "--format=", "--no-color", "--diff-merges=first-parent", "--no-renames", "--no-ext-diff", "--no-textconv"];
  const input = execFileSync("git", [...show, "--binary", sha, "--"], { ...options, windowsHide: true });
  if (!input.length) return "";
  const result = spawnSync("git", ["apply", "--cached", "--check", "--reverse"], { env, input, windowsHide: true });
  if (result.error) throw result.error;
  if (result.status === 0) return "";
  if (result.status !== 1) throw new Error("Cannot check the patch for " + sha);
  const files = git(...show, "--name-only", "-z", sha, "--").split("\0").filter(Boolean);
  const source = files.filter(file => !testFile.test(file));
  const tests = files.filter(file => testFile.test(file));
  return [source.length && "compare " + source.join(", "), tests.length && "check " + tests.join(", ")].filter(Boolean).join(" | ");
}

function check(buildRef, ...finished) {
  if (!buildRef || !finished.length) throw new Error("Usage: node scripts/check-branch-coverage.mjs <build> <finished-branch|base..branch> ...");
  const build = resolve(buildRef);
  const dir = mkdtempSync(join(tmpdir(), "wink-branches-"));
  const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
  try {
    execFileSync("git", ["read-tree", build], { env, windowsHide: true });
    const checked = new Map();
    const hits = [];
    for (const ref of finished) {
      const { name, commits } = changes(build, ref);
      for (const sha of commits) {
        if (!checked.has(sha)) checked.set(sha, review(sha, env));
        const proof = checked.get(sha);
        if (proof) hits.push(`REVIEW ${name} ${sha.slice(0, 9)}  ${proof}`);
      }
    }
    return hits;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

runCheck(import.meta.url, () => check(...process.argv.slice(2)));
