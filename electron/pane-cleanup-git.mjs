import fsp from "node:fs/promises";
import path from "node:path";

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const namespaces = ["refs/heads", "refs/tags", "refs/remotes"];
const localFiles = new Set(["HEAD", "index", "commondir", "gitdir", "logs", "refs", "COMMIT_EDITMSG", "ORIG_HEAD", "FETCH_HEAD"]);
const refFormat = "--format=%(refname)%00%(symref)%00%(objectname)";

async function directRef(git, common, ref) {
  const rows = await git(common, ["for-each-ref", refFormat, ref]);
  const [name, alias, oid, extra] = rows.split("\0");
  return name === ref && !alias && !extra && OID.test(oid) ? oid : null;
}

async function anchor(git, common, head) {
  if (await git(common, ["rev-list", "-1", head, "--not", "--branches", "--tags", "--remotes"])) return null;
  const output = await git(common, ["for-each-ref", "--contains=" + head, refFormat, ...namespaces]);
  for (const prefix of namespaces) {
    for (const row of output.split("\n")) {
      const [name, alias, oid] = row.split("\0");
      if (name.startsWith(prefix + "/") && !alias && OID.test(oid) && await directRef(git, common, name) === oid) return { savedBy: name, tip: oid };
    }
  }
  return null;
}

async function history(git, cwd, ref) {
  const output = await git(cwd, ["log", "-g", "--format=%H", ref]);
  const ids = output ? output.split("\n") : [];
  if (ids.some((id) => !OID.test(id))) throw new Error("invalid checkout history");
  return ids;
}

async function remembered(git, target, common, branch, head) {
  const ids = await history(git, target, "HEAD");
  if (ids[0] !== head) return false;
  const earlier = new Set(ids);
  earlier.delete(head);
  if (branch && earlier.size) {
    for (const id of await history(git, common, branch)) earlier.delete(id);
  }
  const remaining = [...earlier];
  for (let i = 0; i < remaining.length; i += 128) {
    if (await git(common, ["rev-list", "-1", ...remaining.slice(i, i + 128), "--not", "--branches", "--tags", "--remotes"])) return false;
  }
  return true;
}

async function registration(git, common, base, norm) {
  const output = await git(common, ["worktree", "list", "--porcelain", "-z"]);
  if (!output.endsWith("\0\0")) throw new Error("incomplete worktree list");
  const blocks = output.slice(0, -2).split("\0\0");
  let match = null;
  for (const [index, block] of blocks.entries()) {
    const [line, ...fields] = block.split("\0");
    if (!line.startsWith("worktree ") || !path.isAbsolute(line.slice(9))) throw new Error("invalid worktree registration");
    if (await norm(line.slice(9)) !== base) continue;
    if (match) throw new Error("duplicate worktree registration");
    match = { primary: index === 0, fields };
  }
  return match;
}

export async function checkoutPaths(git, cwd) {
  const paths = (await git(cwd, ["rev-parse", "--show-toplevel", "--path-format=absolute", "--git-common-dir", "--absolute-git-dir"])).split(/\r?\n/);
  if (paths.length !== 3 || !paths.every((file) => path.isAbsolute(file))) throw new Error("invalid checkout paths");
  const [target, common, gitdir] = paths.map((file) => path.resolve(file));
  return { target, common, gitdir };
}

export async function checkoutIds({ target, common, gitdir }, root, identity) {
  return { id: await identity(target), adminId: await identity(gitdir), commonId: await identity(common), rootId: await identity(root) };
}

export async function checkoutProof(git, paths, base, norm, directory, absent, disposable) {
  const { target, common, gitdir } = paths;
  if (await norm(common) === await norm(gitdir)) return { reason: "primary checkout" };
  const registered = await registration(git, common, base, norm);
  if (!registered || registered.fields.some((line) => /^prunable(?: |$)/.test(line))) return { reason: "unregistered" };
  if (registered.primary) return { reason: "primary checkout" };
  if (registered.fields.some((line) => /^locked(?: |$)/.test(line))) return { reason: "locked" };
  const objects = path.join(common, "objects");
  if (!await directory(common) || !await directory(gitdir) || !await directory(objects) ||
      await norm(path.dirname(gitdir)) !== await norm(path.join(common, "worktrees")) ||
      !await absent(path.join(objects, "info", "alternates")) || !await absent(path.join(common, "info", "grafts")) ||
      !await absent(path.join(common, "shallow"))) return { reason: "store" };
  if (await disposable(common) || await disposable(objects)) return { reason: "store" };
  if (!(await fsp.lstat(path.join(gitdir, "logs", "HEAD"))).isFile()) return { reason: "unpushed" };
  const pointer = (await fsp.readFile(path.join(gitdir, "gitdir"), "utf8")).trimEnd();
  if (await norm(path.resolve(gitdir, pointer)) !== await norm(path.join(target, ".git")) ||
      !(await fsp.lstat(path.join(target, ".git"))).isFile()) return { reason: "unregistered" };
  for (const item of await fsp.readdir(gitdir, { withFileTypes: true })) {
    if (!localFiles.has(item.name) || (item.isSymbolicLink() && item.name !== "HEAD")) return { reason: "in progress" };
    if (item.isDirectory()) {
      if (!["logs", "refs"].includes(item.name)) return { reason: "in progress" };
      for (const name of await fsp.readdir(path.join(gitdir, item.name))) {
        if (item.name !== "logs" || name !== "HEAD") return { reason: "in progress" };
      }
    }
  }
  const head = await git(target, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (!OID.test(head) || !registered.fields.includes("HEAD " + head)) return { reason: "unpushed" };
  let branch = null;
  try { branch = await git(target, ["symbolic-ref", "-q", "--no-recurse", "HEAD"]); } catch (error) {
    if (error.code !== 1) throw error;
  }
  let saved;
  if (branch !== null) {
    if (!branch.startsWith("refs/heads/") || !registered.fields.includes("branch " + branch) ||
        await directRef(git, common, branch) !== head ||
        await git(common, ["rev-parse", "--verify", branch + "^{commit}"]) !== head) return { reason: "unpushed" };
    saved = { savedBy: branch, tip: head };
  } else if (registered.fields.includes("detached")) saved = await anchor(git, common, head);
  if (!saved || !await remembered(git, target, common, branch, head)) return { reason: "unpushed" };
  const objectsAtHead = await git(common, ["rev-list", "--objects", "--no-object-names", "--missing=print", "-1", head]);
  if (objectsAtHead.split("\n").some((id) => !OID.test(id))) return { reason: "store" };
  return { branch, head, ...saved };
}

export async function verifiedRemoval(git, operation, norm, absent) {
  const { target, gitdir, repo, savedBy, tip } = operation;
  return await absent(target) && await absent(gitdir) && !await registration(git, repo, await norm(target), norm) &&
    await directRef(git, repo, savedBy) === tip;
}

const PRIVATE = /^(?:\.git|\.env(?:\..*)?|\.npmrc|\.pypirc|\.ssh|\.aws|credentials.*|secrets?(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519).*|.*\.(?:db|sqlite3?|db3|mdb)(?:-.*)?|.*\.(?:pem|key|pfx|p12|kdbx|sql|local)(?:\..*)?)$/i;
const OUTPUT = /\.(?:[cm]?js|css|map|html|wasm|pyc|tsbuildinfo|d\.ts|woff2?|png|svg|webp|jpe?g|ico)$/i;

export function ignoredFile(relative, stat) {
  const name = path.basename(relative);
  if (PRIVATE.test(name)) return true;
  if (stat.isDirectory() || stat.isSymbolicLink()) return false;
  if (!stat.isFile()) return true;
  return !relative.split(path.sep).includes("node_modules") && !OUTPUT.test(name);
}

export async function indexState(git, target) {
  if (await git(target, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"])) return { reason: "dirty" };
  const flags = await git(target, ["ls-files", "-v", "-z"]);
  const stage = await git(target, ["ls-files", "--stage", "-z"]);
  const rows = stage.split("\0");
  const files = flags.split("\0");
  if (files.pop() !== "" || rows.pop() !== "" || rows.length !== files.length) return { reason: "dirty" };
  for (const [index, row] of rows.entries()) {
    const match = /^(100644|100755|120000) ([a-f0-9]+) 0\t([\s\S]+)$/.exec(row);
    if (!match || !OID.test(match[2]) || files[index] !== "H " + match[3]) return { reason: "dirty" };
    if (match[1] === "120000") return { reason: "tracked link" };
  }
  return { stage, listed: files.map((line) => line.slice(2)) };
}
