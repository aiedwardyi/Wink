import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const namespaces = ["refs/heads", "refs/tags", "refs/remotes"];
const localFiles = new Set(["HEAD", "index", "commondir", "gitdir", "logs", "refs", "config.worktree", "COMMIT_EDITMSG", "ORIG_HEAD", "FETCH_HEAD"]);
// Git and a helper's start write these. Any other setting is somebody's own, and the saved branch does not hold it.
const toolSetting = /^(?:core\.(?:bare|worktree|sparsecheckout(?:cone)?)|index\.sparse|(?:extensions|wink)\..+)$/;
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
    // Git leaves these behind; an open conflict also shows in the index, as MERGE_RR text or as a *_HEAD file.
    if (item.isFile() && (item.name === "AUTO_MERGE" || item.name === "MERGE_RR" && !(await fsp.lstat(path.join(gitdir, item.name))).size)) continue;
    if (item.name === "locked") return { reason: "locked" };
    if (!localFiles.has(item.name) || (item.isSymbolicLink() && item.name !== "HEAD")) return { reason: "in progress" };
    if (item.name === "config.worktree") {
      const list = await git(common, ["config", "--file", path.join(gitdir, item.name), "--no-includes", "--null", "--list"]);
      const settings = list.split("\0").filter(Boolean).map((row) => row.split(/\n([^]*)/));
      // A helper's start names its hooks a second time.
      const hooks = settings.find(([name]) => name === "wink.hooks")?.[1];
      if (settings.some(([name, value]) => name === "core.hookspath" ? value !== hooks : !toolSetting.test(name))) return { reason: "in progress" };
    }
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

const PRIVATE = /^(?:\.git|\.env(?:\..*)?|\.npmrc|\.pypirc|\.ssh|\.aws|(?:credentials|secrets?)\.json|.*\.(?:db|sqlite3?|db3|mdb)(?:-(?:wal|shm|journal))?)$/i;
// Packages ship files with these names too; one that came in later is somebody's.
const PACKAGE_KEY = /^(?:id_(?:rsa|dsa|ecdsa|ed25519).*|.*\.(?:pem|key|crt|cer|pfx|p12)(?:\..*)?)$/i;
const SHIPPED = /^(?:credentials.*|secrets?(?:\..*)?|.*\.(?:kdbx|sql|local)(?:\..*)?)$/i;
// Compilers and bundlers write these from source.
const COMPILED = /\.(?:[cm]?js|css|map|wasm|pyc|tsbuildinfo|d\.ts)$/i;
// What package managers, bundlers and test runs write beside those, each under its own name: any other name may be somebody's.
const WRITTEN = new RegExp(`(?:^|/)(?:${[
  String.raw`node_modules/(?:\.bin/[^/]+|\.package-lock\.json|\.modules\.yaml|\.yarn-integrity|\.yarn-state\.yml|\.pnpm/lock\.yaml|\.pnpm-workspace-state(?:-v\d+)?\.json)`,
  String.raw`\.vite/(?:deps[\w-]*/(?:_metadata|package)|vitest/(?:[0-9a-f]{40}/)?results)\.json|(?:dist(?:-[\w-]+)?|build)/(?:[\w-]+/)?(?:\.vite/)?(?:asset-|ssr-)?manifest\.json`,
  String.raw`\.next/(?:BUILD_ID|trace(?:-build)?|turbopack|(?:package|[\w-]+-manifest|export-marker|required-server-files|next(?:-minimal)?-server\.js\.nft|diagnostics/[\w-]+)\.json|types/.+\.ts)`,
  String.raw`\.next/(?:cache/(?:\.\w+info|fetch-cache/[0-9a-f]{64}|webpack/.+\.pack(?:\.gz)?(?:\.old)?)|static/media/[^/]+\.[\w~-]{12,}\.\w+)`,
  String.raw`\.next/server/(?:(?:app|pages)/.+\.(?:html|json|rsc|meta|body)|(?:[\w-]+-manifest|prefetch-hints|.+\.nft)\.json)`,
  String.raw`coverage/(?:lcov\.info|clover\.xml|coverage-(?:final|summary)\.json|(?:.+/)?(?:(?:index|[^/]+\.[cm]?[jt]sx?)\.html|(?:favicon|sort-arrow-sprite)\.png))`,
  String.raw`\.pytest_cache/(?:CACHEDIR\.TAG|README\.md|\.gitignore|v/cache/(?:lastfailed|nodeids|stepwise))`,
].join("|")})$`);

// A copy into build output keeps its bytes, so only a file git holds byte for byte is one.
async function blob(file, size, algorithm) {
  const hash = crypto.createHash(algorithm).update(`blob ${size}\0`);
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

// A bundler swaps a page's links to its own scripts and styles; every other line stays as it was, down to a space.
// A tag with any other mark or value may say something of its own, so it stays too.
const MARK = String.raw`\s+(?:type="(?:module|text/javascript|text/css)"|rel="(?:stylesheet|modulepreload|preload)"|as="(?:script|style)"|integrity="sha\d+-[\w+/]+=*"|(?:src|href)="(?!//)[^"?#&:\\\s]+"|defer="defer"|(?:crossorigin|defer|async|nomodule)(?:="")?)(?=[\s/>])`;
const LINK = new RegExp(`<script(?:${MARK})+\\s*></script>|<link(?:${MARK})+\\s*/?>`, "gi");
// latin1 keeps every byte of a page apart, whatever it is written in.
const withoutLinks = async (page) => (await fsp.readFile(page, "latin1")).split(/[ \t\r]*\n/).flatMap((line) => {
  const left = line.replace(LINK, "");
  return left === line || left.trim() ? [left] : [];
}).join("\n");

// Ignored output a build makes again; any other ignored file may be the only copy of user data.
const REBUILT_RE = /^(?:node_modules|dist(?:-[\w-]+)?|build|coverage|\.next|\.nuxt|\.vite|\.turbo|\.cache|\.parcel-cache|test-results|playwright-report|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|next-env\.d\.ts|.*\.tsbuildinfo)$/;

/** Tells whether an ignored file may be the only copy: no folder name says what is in it, so every file answers for itself. */
export function ignoredFile(git, target, index, absent, canonical) {
  const sources = new Set();
  for (const file of index.listed) for (let at = file.indexOf("/"); at > 0; at = file.indexOf("/", at + 1)) sources.add(canonical(file.slice(0, at)));
  const rebuilt = (file) => REBUILT_RE.test(path.posix.basename(file)) && !sources.has(canonical(file.replace(/\/$/, "")));
  const built = async (file, name) => {
    const pages = /\.html$/i.test(name) ? index.listed.filter((page) => path.posix.basename(page) === name) : [];
    if (!pages.length) return false;
    const own = await withoutLinks(file);
    for (const page of pages) if (await withoutLinks(path.join(target, page)) === own) return true;
    return false;
  };
  const packages = new Map();
  let sizes = null;
  const tracked = async () => {
    const rows = (await git(target, ["ls-tree", "-r", "-l", "-z", "HEAD"])).split("\0").filter(Boolean);
    const found = new Map();
    for (const row of rows) {
      const [, oid, size] = /^\d+ blob ([0-9a-f]+) +(\d+)\t/.exec(row) ?? [];
      if (oid) found.set(+size, (found.get(+size) ?? new Set()).add(oid));
    }
    return found;
  };
  const installed = async (file, parts) => {
    const at = parts.lastIndexOf("node_modules");
    if (at < 0) return {};
    const depth = at + (parts[at + 1]?.startsWith("@") ? 3 : 2);
    if (parts.length <= depth || parts[at + 1].startsWith(".")) return {};
    const root = path.join(file, ...parts.slice(depth).map(() => ".."));
    const manifest = path.join(root, "package.json");
    if (!packages.has(root)) packages.set(root, await absent(manifest) ? NaN : (await fsp.lstat(manifest)).birthtimeMs);
    return { came: packages.get(root), beside: parts.length === depth + 1 };
  };
  const onlyCopy = async (file, relative, stat) => {
    const name = path.basename(relative);
    const parts = relative.split(path.sep);
    const { came, beside } = await installed(file, parts);
    if (PRIVATE.test(name)) return true;
    if (PACKAGE_KEY.test(name)) {
      if (!(came >= 0)) return true;
      // A fresh write beside the manifest has no older archive timestamp to identify it as a copy.
      const unpacked = stat.birthtimeMs - came < 30_000 && (!beside || stat.mtimeMs < stat.birthtimeMs);
      if (!(stat.nlink > 1 || unpacked)) return true;
    } else if (SHIPPED.test(name) && !(stat.birthtimeMs - came < 600_000)) return true;
    if (stat.isDirectory() || stat.isSymbolicLink()) return false;
    if (!stat.isFile()) return true;
    if (came >= 0 || COMPILED.test(name) || WRITTEN.test(parts.join("/")) || await built(file, name)) return false;
    const same = (await (sizes ??= tracked())).get(stat.size);
    return !same || !same.has(await blob(file, stat.size, [...same][0].length === 64 ? "sha256" : "sha1"));
  };
  return { sources, rebuilt, onlyCopy };
}

export const ignoredFiles = (git, target) => git(target, ["ls-files", "-z", "-o", "-i", "--exclude-standard", "--directory"]);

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
