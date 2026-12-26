import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { removeTempDir } from "../server/testing/cleanup.ts";
import { createPaneCleanup } from "./pane-cleanup.mjs";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const windows = process.platform === "win32";
const linkType = windows ? "junction" : "dir";
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
// Cleanup works with long paths, and TEMP can be a short alias such as C:\Users\RUNNER~1.
const scratchRoot = fs.realpathSync.native(process.env.ORBIT_SCRATCH || os.tmpdir());

function fixture(t) {
  const home = fs.mkdtempSync(path.join(scratchRoot, "pane-press-"));
  const tempRoot = path.join(home, "temp");
  const worktreeRoot = path.join(home, "worktrees");
  const main = path.join(home, "repo");
  for (const dir of [tempRoot, worktreeRoot, main, path.join(home, ".orbit")]) fs.mkdirSync(dir);
  git(main, "init", "--quiet");
  for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.test"], ["core.autocrlf", "false"]]) git(main, "config", key, value);
  fs.writeFileSync(path.join(main, "file"), "saved");
  fs.writeFileSync(path.join(main, ".gitignore"), "node_modules\ndist\n.next\n.pytest_cache\n.env\n*.sqlite\n");
  fs.writeFileSync(path.join(main, "logo.png"), "logo");
  fs.writeFileSync(path.join(main, "index.html"), "<main></main>");
  git(main, "add", ".");
  git(main, "commit", "--quiet", "-m", "fixture");
  let time = Date.now();
  let open = [];
  const rows = [];
  const pinned = [];
  const warnings = [];
  const f = {
    home, tempRoot, worktreeRoot, main, pinned, warnings, rows,
    ledger: path.join(home, ".orbit", "pane-ledger.json"),
    advance: (ms) => { time += ms; },
    open: (panes) => { open = panes; },
    /** A worker folder with `bytes` of committed work; `row` false leaves it out of the ledger, as when a bot ran git worktree add. */
    add(name, { bytes = 1_000, row = {} } = {}) {
      const target = path.join(worktreeRoot, name);
      git(main, "worktree", "add", "--quiet", "-b", `test-${name}`, target);
      fs.writeFileSync(path.join(target, "work"), name.padEnd(bytes, "."));
      git(target, "add", "work");
      git(target, "commit", "--quiet", "-m", name);
      if (row) rows.push({ id: name, botId: "bot", label: "worker", cwd: target, tempRoot, scratch: null, openedAt: Date.now(), closedAt: time, over: true, keep: false, reported: false, repo: path.join(main, ".git"), ...row });
      return target;
    },
    start() {
      // The panes closed once their files were written.
      const late = Math.max(0, Date.now() - time);
      time += late;
      for (const row of rows) row.closedAt += late;
      // The sweep only looks in repositories the ledger names.
      if (!rows.some((row) => row.repo)) rows.push({ id: "elsewhere", botId: "bot", label: "worker", cwd: home, tempRoot, scratch: null, openedAt: time, closedAt: time, repo: path.join(main, ".git") });
      fs.writeFileSync(f.ledger, JSON.stringify(rows));
      return f.wake();
    },
    /** Wink started again on the ledger it left. */
    wake() {
      f.cleanup?.dispose();
      f.cleanup = createPaneCleanup({ home, tempRoot, worktreeRoot, pinned, now: () => time, setPriority: () => {}, warn: (error) => warnings.push(error), schedule: () => ({ unref() {} }), cancel: () => {} });
      f.cleanup.start(() => open);
      return f.cleanup;
    },
  };
  t.after(async () => { f.cleanup?.dispose(); await f.cleanup?.flush(); await removeTempDir(home); });
  return f;
}

/** Every file, folder and link below `root` with its bytes; links are named, never followed. */
function contents(root) {
  const found = {};
  for (const name of fs.readdirSync(root).sort()) {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) found[name] = `-> ${fs.readlinkSync(file)}`;
    else found[name] = stat.isDirectory() ? contents(file) : fs.readFileSync(file, "base64");
  }
  return found;
}
function bytes(root) {
  return fs.readdirSync(root).reduce((sum, name) => {
    const stat = fs.lstatSync(path.join(root, name));
    return sum + (stat.isSymbolicLink() ? 0 : stat.isDirectory() ? bytes(path.join(root, name)) : stat.size);
  }, 0);
}
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const link = (destination, file) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.symlinkSync(destination, file, linkType); };

/** Leaves `target` on a branch whose one file conflicts with test-other. */
function conflict(f, target) {
  if (!git(f.main, "branch", "--list", "test-other")) {
    const other = path.join(f.home, "other");
    git(f.main, "worktree", "add", "--quiet", "-b", "test-other", other);
    fs.writeFileSync(path.join(other, "file"), "other");
    git(other, "commit", "--quiet", "-am", "other");
  }
  fs.writeFileSync(path.join(target, "file"), "mine");
  git(target, "commit", "--quiet", "-am", "mine");
}

/** Commits files to the folder's branch. */
function save(dir, files) {
  for (const [name, text] of Object.entries(files)) put(path.join(dir, name), text);
  git(dir, "add", ...Object.keys(files));
  git(dir, "commit", "--quiet", "-m", "more");
}
/** A saved project that asks for the package `fonts`, installed at `modules`. */
function install(dir, modules = path.join(dir, "node_modules")) {
  save(dir, { "package.json": JSON.stringify({ dependencies: { fonts: "1.0.0" } }) });
  put(path.join(modules, "fonts", "package.json"), "{}");
  put(path.join(modules, "fonts", "files", "sans.woff2"), "sans");
}

/** A page in build output beside the saved one of its name. */
const page = (saved, own) => ["dirty", (f, dir) => { save(dir, { "report.html": saved }); put(path.join(dir, "dist", "report.html"), own); }];

// Each makes one folder a press must leave, and says why it stayed.
const STAYS = {
  "uncommitted edit": ["dirty", (f, dir) => put(path.join(dir, "file"), "edited")],
  "untracked file": ["dirty", (f, dir) => put(path.join(dir, "draft.txt"), "draft")],
  "ignored env file": ["dirty", (f, dir) => put(path.join(dir, ".env"), "KEY=1")],
  "ignored database": ["dirty", (f, dir) => put(path.join(dir, "notes.sqlite"), "rows")],
  "private file in build output": ["dirty", (f, dir) => put(path.join(dir, "dist", ".env"), "KEY=1")],
  "private file in a tool's cache": ["dirty", (f, dir) => put(path.join(dir, ".next", "cache", ".env"), "KEY=1")],
  "draft in a tool's cache": ["dirty", (f, dir) => put(path.join(dir, ".next", "plan.ts"), "plan")],
  "note in a test cache": ["dirty", (f, dir) => put(path.join(dir, ".pytest_cache", "findings"), "found")],
  "picture only in build output": ["dirty", (f, dir) => put(path.join(dir, "dist", "photo.png"), "shot")],
  "page only in build output": ["dirty", (f, dir) => put(path.join(dir, "dist", "report.html"), "<p>numbers</p>")],
  "page of its own under a saved page's name": ["dirty", (f, dir) => put(path.join(dir, "dist", "index.html"), "<p>numbers</p>")],
  "saved page with numbers of its own": ["dirty", (f, dir) => put(path.join(dir, "dist", "index.html"), "<main></main><script>const rows = [1, 2];</script>")],
  "saved page with other columns": page("<pre>1     23</pre>", "<pre>12    3</pre>"),
  "saved page with a drawing of its own": page('<img src="data:image/svg+xml,0">', '<img src="data:image/svg+xml,173">'),
  "saved page whose script tag holds other numbers": page('<script src="/chart.js" data-rows="0"></script>', '<script src="/chart.js" data-rows="173"></script>'),
  "saved page whose script tag runs something else": page('<script src="app.js" onload="count(0)"></script>', '<script src="app.js" onload="count(173)"></script>'),
  "saved page whose script asks for other numbers": page('<script src="app.js?orders=0"></script>', '<script src="app.js?orders=173"></script>'),
  "saved page whose script starts elsewhere": page('<script src="app.js#0"></script>', '<script src="app.js#173"></script>'),
  "saved page whose script is written in its link": page('<script src=" data:text/javascript,count(0)"></script>', '<script src=" data:text/javascript,count(173)"></script>'),
  "saved page whose script is written in its link, spelled out": page('<script src="data&colon;text/javascript,count(0)"></script>', '<script src="data&colon;text/javascript,count(173)"></script>'),
  "saved page whose style link has another title": page('<link rel="stylesheet" href="a.css" title="0 orders">', '<link rel="stylesheet" href="a.css" title="173 orders">'),
  "saved page whose script tag has another id": page('<script id="n0" src="app.js"></script>', '<script id="n173" src="app.js"></script>'),
  "saved page that links to another page": page('<link rel="next" href="0.html">', '<link rel="next" href="173.html">'),
  "saved page whose script tag is of another kind": page('<script type="text/plain" src="0.txt"></script>', '<script type="text/plain" src="173.txt"></script>'),
  "saved page in an older alphabet": page(Buffer.from([0xb0, 0xa1]), Buffer.from([0xb3, 0xaa])),
  "module types only in build output": ["dirty", (f, dir) => put(path.join(dir, "dist", "spec.d.mts"), "export interface Plan {}")],
  "note beside the packages": ["dirty", (f, dir) => put(path.join(dir, "node_modules", "notes", "todo.txt"), "todo")],
  "added by hand": ["unsure", (f) => f.rows.pop()],
  "path used again by another repository": ["unsure", (f, dir) => {
    git(f.main, "worktree", "remove", dir);
    const other = path.join(f.home, "other-repo");
    git(f.home, "clone", "--quiet", f.main, other);
    git(other, "worktree", "add", "--quiet", "-b", "again", dir);
  }],
  "font copied from a package": ["dirty", (f, dir) => { install(dir); put(path.join(dir, "dist", "sans.woff2"), "sans"); }],
  "copy of a saved file with other line ends": ["dirty", (f, dir) => { save(dir, { ".gitattributes": "*.md eol=crlf\n", "guide.md": "one\r\ntwo\r\n" }); put(path.join(dir, "dist", "guide.md"), "one\r\ntwo\r\n"); }],
  "font no package holds": ["dirty", (f, dir) => { install(dir); put(path.join(dir, "dist", "sans.woff2"), "mine"); }],
  "font of a package nobody asks for": ["dirty", (f, dir) => { install(dir); save(dir, { "package.json": "{}" }); put(path.join(dir, "dist", "sans.woff2"), "sans"); }],
  "private file a package also holds": ["dirty", (f, dir) => { install(dir); for (const at of ["dist", "node_modules/fonts"]) put(path.join(dir, at, "credentials.json"), "{}"); }],
  "picture only in a workspace package's build output": ["dirty", (f, dir) => {
    save(dir, { "package.json": JSON.stringify({ dependencies: { ui: "workspace:*" } }), "ui/package.json": "{}" });
    put(path.join(dir, "ui", "dist", "photo.png"), "shot");
    link(path.join(dir, "ui"), path.join(dir, "node_modules", "ui"));
  }],
  "edited copy of a saved file": ["dirty", (f, dir) => { save(dir, { ".gitattributes": "*.md eol=crlf\n", "guide.md": "one\r\ntwo\r\n" }); put(path.join(dir, "dist", "guide.md"), "one\r\nTWO\r\n"); }],
  "old record that names no repository": ["unsure", (f) => { f.rows.at(-1).repo = undefined; }],
  "old record of a checkout made later": ["unsure", (f, dir, name) => {
    git(f.main, "worktree", "remove", dir);
    execFileSync("git", ["-C", f.main, "worktree", "add", "--quiet", dir, `test-${name}`], { windowsHide: true, stdio: "ignore", env: { ...process.env, GIT_COMMITTER_DATE: new Date(Date.now() + MINUTE_MS).toISOString() } });
    Object.assign(f.rows.at(-1), { repo: undefined, openedAt: Date.now() });
  }],
  "old record of a checkout moved here": ["unsure", (f, dir) => {
    const from = f.add("elsewhere", { row: null });
    git(f.main, "worktree", "remove", dir);
    git(f.main, "worktree", "move", from, dir);
    Object.assign(f.rows.at(-1), { repo: undefined, openedAt: Date.now() });
  }],
  "pane closed a moment ago": ["inUse", (f) => { f.rows.at(-1).closedAt += QUIET_MS - MINUTE_MS; }],
  "closed pane that can be opened again": ["inUse", (f, dir, name) => f.open([{ id: name, label: "worker", cwd: dir, closed: true }])],
  "note in build output": ["dirty", (f, dir) => put(path.join(dir, "dist", "plan.md"), "plan")],
  "detached commit on no branch": ["unpushed", (f, dir) => { git(dir, "switch", "--quiet", "--detach"); put(path.join(dir, "file"), "detached"); git(dir, "commit", "--quiet", "-am", "detached"); }],
  "commit only in the folder's history": ["unpushed", (f, dir, name) => { git(dir, "switch", "--quiet", "--detach"); put(path.join(dir, "file"), "earlier"); git(dir, "commit", "--quiet", "-am", "earlier"); git(dir, "switch", "--quiet", `test-${name}`); }],
  "open pane": ["inUse", (f, dir) => f.open([{ id: "live", label: "live", cwd: dir }])],
  locked: ["pinned", (f, dir) => git(f.main, "worktree", "lock", dir)],
  pinned: ["pinned", (f, dir) => f.pinned.push(dir)],
  "half-done merge": ["dirty", (f, dir) => { conflict(f, dir); assert.throws(() => git(dir, "merge", "test-other")); }],
  "half-done rebase": ["dirty", (f, dir) => { conflict(f, dir); assert.throws(() => git(dir, "rebase", "test-other")); }],
  "linked from the main checkout": ["unsure", (f, dir) => { put(path.join(dir, "node_modules", "pkg", "index.js"), "shared"); link(path.join(dir, "node_modules"), path.join(f.main, "node_modules")); }],
  "linked from a folder that stays": ["unsure", (f, dir) => {
    put(path.join(dir, "node_modules", "pkg", "index.js"), "shared");
    const user = f.add("link-user");
    link(path.join(dir, "node_modules"), path.join(user, "node_modules"));
    put(path.join(user, "file"), "edited");
  }],
};
// Elsewhere every press waits the day.
if (windows) STAYS["pane that ended on its own"] = ["inUse", (f) => { f.rows.at(-1).over = undefined; }];
if (windows) STAYS["file written after its pane was closed"] = ["inUse", (f) => { f.rows.at(-1).closedAt -= MINUTE_MS; }];
if (windows) STAYS["running process"] = ["inUse", async (f, dir, name, t) => {
  const child = spawn(process.execPath, ["-e", "process.stdout.write('ready');process.stdin.resume()"], { cwd: dir, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  t.after(async () => { child.stdin.end(); await once(child, "exit"); });
  await once(child.stdout, "data");
}];

// Off Windows a press waits the day too, since nothing there shows that no program has a folder open.
const QUIET_MS = windows ? 11 * MINUTE_MS : 25 * 60 * MINUTE_MS;

for (const [kind, [reason, make]] of Object.entries(STAYS)) {
  test(`a press leaves the folder and the number leaves it out: ${kind}`, async (t) => {
    const f = fixture(t);
    t.after(() => { if (fs.existsSync(path.join(f.main, "node_modules"))) fs.unlinkSync(path.join(f.main, "node_modules")); });
    const target = f.add("stays");
    await make(f, target, "stays", t);
    const before = contents(target);
    f.start();
    f.advance(QUIET_MS);
    assert.equal((await f.cleanup.measure()).total, 0);
    const { cleaned } = await f.cleanup.clean();
    assert.deepEqual([cleaned.freed, cleaned.removed], [0, 0]);
    assert.ok(cleaned.kept.some((group) => group.reason === reason && group.names.includes("stays")), JSON.stringify(cleaned.kept));
    assert.deepEqual(contents(target), before);
    assert.deepEqual(f.warnings, []);
  });
}

test("one press frees the named bytes, keeps the rest byte for byte, and the next finds nothing", async (t) => {
  const f = fixture(t);
  t.after(() => { if (fs.existsSync(path.join(f.main, "node_modules"))) fs.unlinkSync(path.join(f.main, "node_modules")); });
  const goes = [];
  const add = (name, options) => { const dir = f.add(name, options); goes.push(dir); return dir; };
  for (let i = 0; i < 8; i++) add(`owned-${i}`, { bytes: 10_000 * (i + 1) });
  for (let i = 0; i < 16; i++) add(`second-${i}`, { bytes: 3_000 * (i + 1), row: { botId: "second" } });
  const built = add("built");
  put(path.join(built, "dist", "app.js"), "b".repeat(20_000));
  put(path.join(built, ".next", "server", "page.js"), "p".repeat(700));
  fs.copyFileSync(path.join(f.main, "logo.png"), path.join(built, "dist", "logo-4f2a.png"));
  save(built, { "ui/index.html": '<head>\n  <link rel="icon" href="/logo.svg?v=2" />\n</head>\n<div id="root"></div>\r\n<script type="module" src="/app.ts"></script>\r\n</body>\n' });
  put(path.join(built, "dist", "index.html"), '<head>\n  <link rel="icon" href="/logo.svg?v=2" />\n  <script type="module" crossorigin src="/assets/app-9c.js" integrity="sha384-oqVuAf/Xy+9c="></script>\n  <link rel="modulepreload" crossorigin href="/assets/vendor-3d.js">\n  <link rel="stylesheet" crossorigin href="/assets/app-1b.css">\n</head>\n<div id="root"></div>\r\r\n</body>\n');
  put(path.join(built, "node_modules", "pkg", "package.json"), "{}");
  put(path.join(built, "node_modules", "pkg", "README.md"), "read me");
  // One file in two folders that both go is freed once.
  const twin = path.join(add("twin"), "dist", "app.js");
  fs.mkdirSync(path.dirname(twin));
  fs.linkSync(path.join(built, "dist", "app.js"), twin);
  const provider = add("provider");
  put(path.join(provider, "node_modules", "pkg", "index.js"), "p".repeat(30_000));
  link(path.join(provider, "node_modules"), path.join(add("consumer"), "node_modules"));
  const shared = path.join(f.home, "shared");
  put(path.join(shared, "pkg", "index.js"), "shared");
  link(shared, path.join(add("links-out"), "node_modules"));
  fs.writeFileSync(path.join(git(add("merged"), "rev-parse", "--absolute-git-dir"), "MERGE_RR"), "");
  // A second Wink on the same PC watches the same folders; only a program working inside one keeps it.
  const watcher = fs.watch(add("watched"), { recursive: windows }, () => {});
  t.after(() => watcher.close());
  const stays = [];
  const open = [];
  const { open: setOpen } = f;
  f.open = (panes) => { open.push(...panes); setOpen(open); };
  for (const [at, [, make]] of Object.values(STAYS).entries()) {
    const dir = f.add(`stay-${at}`);
    await make(f, dir, `stay-${at}`, t);
    stays.push(dir);
  }
  const clone = path.join(f.worktreeRoot, "clone");
  git(f.home, "clone", "--quiet", f.main, clone);
  const outside = path.join(f.home, "outside");
  git(f.main, "worktree", "add", "--quiet", "-b", "test-outside", outside);
  const plain = path.join(f.worktreeRoot, "plain");
  put(path.join(plain, "notes.txt"), "mine");
  const foreign = path.join(f.tempRoot, "wink-foreign");
  put(path.join(foreign, "notes.txt"), "not marked");
  stays.push(path.join(f.worktreeRoot, "link-user"), clone, outside, plain, foreign, shared, f.main);
  f.start();
  f.advance(QUIET_MS);
  const known = goes.reduce((sum, dir) => sum + bytes(dir), 0) - 20_000;

  const named = await f.cleanup.measure();
  // The main checkout's .git loses the registrations of what goes, so its files alone are compared.
  const kept = () => stays.map((dir) => { const { ".git": _gitdir, ...files } = contents(dir); return files; });
  const before = kept();
  assert.equal(named.total, known);
  assert.equal(named.bots.reduce((sum, bot) => sum + bot.folders, 0), goes.length);
  assert.deepEqual(goes.filter((dir) => !fs.existsSync(dir)), []);

  const after = await f.cleanup.clean();
  assert.deepEqual(goes.filter((dir) => fs.existsSync(dir)), []);
  assert.deepEqual([after.cleaned.freed, after.cleaned.removed, after.total], [named.total, goes.length, 0]);
  assert.deepEqual(kept(), before);
  for (const dir of goes) assert.equal(git(f.main, "show", `test-${path.basename(dir)}:work`).startsWith(path.basename(dir)), true);

  assert.equal((await f.cleanup.measure()).total, 0);
  const again = await f.cleanup.clean();
  assert.deepEqual([again.cleaned.freed, again.cleaned.removed], [0, 0]);
  assert.deepEqual(kept(), before);
  assert.deepEqual(f.warnings, []);
  t.diagnostic(`named ${named.total}, freed ${after.cleaned.freed}, ${goes.length} went, ${stays.length} stayed`);
});

test("a folder written to in the last minutes waits, then goes without a day's wait", { skip: !windows && "elsewhere a press waits the day" }, async (t) => {
  const f = fixture(t);
  const target = f.add("fresh");
  f.start();
  assert.equal((await f.cleanup.measure()).total, 0);
  assert.deepEqual((await f.cleanup.clean()).cleaned.kept, [{ reason: "inUse", count: 1, names: ["fresh"] }]);
  f.advance(QUIET_MS);
  await f.cleanup.measure();
  assert.equal((await f.cleanup.clean()).cleaned.removed, 1);
  assert.equal(fs.existsSync(target), false);
});

for (const kind of ["added by hand", "font copied from a package", "old record that names no repository", "font no package holds", "picture only in a workspace package's build output", "edited copy of a saved file", "old record of a checkout made later", "old record of a checkout moved here", "draft in a tool's cache", "picture only in build output", "closed pane that can be opened again", "linked from the main checkout"]) {
  test(`the sweep nobody asked for leaves the folder too: ${kind}`, async (t) => {
    const f = fixture(t);
    t.after(() => { if (fs.existsSync(path.join(f.main, "node_modules"))) fs.unlinkSync(path.join(f.main, "node_modules")); });
    const target = f.add("stays");
    const goes = f.add("goes");
    f.rows.reverse();
    await STAYS[kind][1](f, target, "stays", t);
    const before = contents(target);
    f.start();
    f.advance(3 * 24 * 60 * MINUTE_MS);
    await f.cleanup.sweep();
    assert.deepEqual(contents(target), before);
    assert.equal(fs.existsSync(goes), false);
  });
}

test("a press in the app takes a folder that holds an Electron archive", { skip: !windows && "elsewhere an open file can be deleted" }, async (t) => {
  const f = fixture(t);
  const electron = createRequire(import.meta.url)("electron");
  const target = f.add("goes");
  install(target);
  fs.copyFileSync(path.join(path.dirname(electron), "resources", "default_app.asar"), path.join(target, "node_modules", "fonts", "app.asar"));
  const old = new Date(Date.now() - 2 * 24 * 60 * MINUTE_MS);
  const age = (dir) => {
    for (const name of fs.readdirSync(dir)) if (fs.lstatSync(path.join(dir, name)).isDirectory()) age(path.join(dir, name)); else fs.utimesSync(path.join(dir, name), old, old);
    fs.utimesSync(dir, old, old);
  };
  age(git(target, "rev-parse", "--absolute-git-dir"));
  age(target);
  f.rows[0].closedAt = old.getTime();
  fs.writeFileSync(f.ledger, JSON.stringify(f.rows));
  fs.writeFileSync(path.join(f.home, ".orbit", "cleanup-sweep.json"), JSON.stringify({ at: Date.now(), done: true }));
  const size = bytes(target);
  const script = `import(process.argv[1]).then(async ({ createPaneCleanupWorker }) => {
    const worker = createPaneCleanupWorker(JSON.parse(process.argv[2]));
    worker.start(() => []);
    await worker.storage();
    await worker.flush();
    const { total, at } = await worker.storage();
    await worker.clean(at);
    await worker.flush();
    const { cleaned } = await worker.storage();
    console.log(JSON.stringify({ total, removed: cleaned.removed, kept: cleaned.kept }));
    await worker.dispose();
  })`;
  const options = { home: f.home, tempRoot: f.tempRoot, worktreeRoot: f.worktreeRoot, dataDir: path.join(f.home, ".orbit") };
  const said = execFileSync(electron, ["-e", script, new URL("./pane-cleanup.mjs", import.meta.url).href, JSON.stringify(options)], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
  assert.deepEqual(JSON.parse(said), { total: size, removed: 1, kept: [] });
  assert.equal(fs.existsSync(target), false);
});

test("Wink quitting in the middle of a press lets go of every folder it watched", async (t) => {
  const f = fixture(t);
  f.add("goes");
  f.start();
  f.advance(QUIET_MS);
  await f.cleanup.measure();
  const watching = new Set();
  const { watch } = fs;
  t.mock.method(fs, "watch", (...args) => {
    const watcher = watch(...args);
    watching.add(watcher);
    const close = watcher.close.bind(watcher);
    watcher.close = () => { watching.delete(watcher); close(); };
    return watcher;
  });
  let left;
  const { mkdtemp } = fsp;
  t.mock.method(fsp, "mkdtemp", (...args) => {
    left ??= [watching.size, (f.cleanup.dispose(), watching.size)];
    return mkdtemp(...args);
  });
  await f.cleanup.clean();
  assert.ok(left[0] > 0);
  assert.equal(left[1], 0);
});

test("a press takes only what the shown number was made of", async (t) => {
  const f = fixture(t);
  const [shown, late, swapped] = ["shown", "late", "swapped"].map((name) => f.add(name));
  put(path.join(late, "file"), "edited");
  f.start();
  f.advance(QUIET_MS);
  const { at } = await f.cleanup.measure();
  const size = bytes(shown);
  git(late, "checkout", "--quiet", "--", "file");
  fs.renameSync(swapped, path.join(f.home, "aside"));
  fs.cpSync(path.join(f.home, "aside"), swapped, { recursive: true });
  f.advance(QUIET_MS);
  const first = await f.cleanup.clean(at);
  assert.deepEqual([shown, late, swapped].map((dir) => fs.existsSync(dir)), [false, true, true]);
  assert.deepEqual([first.cleaned.freed, first.cleaned.removed], [size, 1]);
  await f.cleanup.measure();
  assert.equal((await f.cleanup.clean(at)).cleaned.removed, 0);
  assert.equal(fs.existsSync(late), true);
  f.advance(DAY_MS);
  await f.cleanup.clean((await f.cleanup.measure()).at);
  assert.equal(fs.existsSync(late), false);
});

// Each changes a folder after its number is shown.
const CHANGES = {
  "a new file in build output": (f, dir) => put(path.join(dir, "dist", "late.js"), "late"),
  "a second build": (f, dir) => put(path.join(dir, "dist", "app.js"), "again"),
  "a commit": (f, dir) => git(dir, "commit", "--quiet", "--allow-empty", "-m", "later"),
  "another branch": (f, dir) => git(dir, "switch", "--quiet", "-c", "later"),
  "a file in its scratch folder": (f) => put(path.join(f.tempRoot, "wink-WORKER", "late.txt"), "late"),
};
for (const [change, make] of Object.entries(CHANGES)) test(`a press leaves a folder that got ${change} after the number, and the next number has it`, async (t) => {
  const f = fixture(t);
  const scratch = path.join(f.tempRoot, "wink-WORKER");
  const target = f.add("changes", { row: change.includes("scratch") ? { label: "WORKER", scratch } : {} });
  put(path.join(target, "dist", "app.js"), "built");
  if (change.includes("scratch")) put(path.join(scratch, "note.txt"), "note");
  f.start();
  f.cleanup.mark(scratch);
  f.advance(2 * DAY_MS);
  const { at, total } = await f.cleanup.measure();
  assert.ok(total > 0);
  make(f, target);
  f.advance(2 * DAY_MS);
  const left = change.includes("scratch") ? scratch : target;
  await f.cleanup.clean(at);
  assert.equal(fs.existsSync(left), true);
  await f.cleanup.clean((await f.cleanup.measure()).at);
  assert.equal(fs.existsSync(left), false);
});

for (const [state, prepare] of [["is still being counted", (f) => { f.cleanup.storage(); }], ["could not be counted", async (f) => {
  await f.cleanup.measure();
  // A closed row whose label is not text stops the measure partway.
  fs.writeFileSync(f.ledger, JSON.stringify([{ id: "unreadable", instance: "second", cwd: f.home, tempRoot: f.tempRoot, label: 5, closedAt: 1 }]));
  assert.equal((await f.cleanup.measure()).failed, true);
}]]) test(`a press while the number ${state} takes nothing`, async (t) => {
  const f = fixture(t);
  const target = f.add("uncounted");
  f.start();
  f.advance(QUIET_MS);
  await prepare(f);
  const { at } = f.cleanup.storage();
  assert.equal((await f.cleanup.clean(at)).cleaned?.removed ?? 0, 0);
  assert.equal(fs.existsSync(target), true);
});

test("a file saved right as its pane closes is the pane's own", async (t) => {
  const f = fixture(t);
  const target = f.add("last");
  const file = path.join(target, "dist", "app.js");
  put(file, "built");
  f.start();
  // Windows stamps a file up to some milliseconds ahead of the clock read after it.
  const ahead = (f.rows.at(-1).closedAt + 3) / 1_000;
  for (const at of [file, path.dirname(file), target]) fs.utimesSync(at, ahead, ahead);
  f.advance(QUIET_MS);
  await f.cleanup.clean((await f.cleanup.measure()).at);
  assert.equal(fs.existsSync(target), false);
});

for (const [ending, goes] of [["closed on purpose", windows], ["that ended on its own", false], ["cut off by a restart", false]]) test(`the folder of a pane ${ending} ${goes ? "goes after minutes" : "waits the day"}`, async (t) => {
  const f = fixture(t);
  const target = f.add("worker", { row: false });
  const session = { id: "pane", botId: "bot", label: "worker", cwd: target, tempRoot: f.tempRoot };
  f.start();
  f.cleanup.opened(session);
  await f.cleanup.flush();
  if (ending === "closed on purpose") await f.cleanup.closed(session, true);
  else if (ending === "that ended on its own") f.cleanup.exited(session);
  else f.wake();
  f.advance(11 * MINUTE_MS);
  await f.cleanup.clean((await f.cleanup.measure()).at);
  assert.equal(fs.existsSync(target), !goes);
  f.advance(DAY_MS);
  await f.cleanup.clean((await f.cleanup.measure()).at);
  assert.equal(fs.existsSync(target), false);
});

test("a folder that could not go is still in the number, and the next press takes it", async (t) => {
  const f = fixture(t);
  const target = f.add("stuck");
  f.add("goes");
  f.start();
  f.advance(QUIET_MS);
  await f.cleanup.measure();
  const stuck = t.mock.method(fsp, "mkdtemp", () => { throw new Error("disk went away"); });
  const { cleaned, total, bots } = await f.cleanup.clean();
  assert.deepEqual([cleaned.freed, cleaned.removed], [0, 0]);
  assert.equal(total, bytes(target) + bytes(path.join(f.worktreeRoot, "goes")));
  assert.deepEqual(bots, [{ botId: "bot", bytes: total, folders: 2 }]);
  stuck.mock.restore();
  const next = await f.cleanup.clean();
  assert.deepEqual([next.cleaned.freed, next.cleaned.removed, next.total], [total, 2, 0]);
});

test("the freed number is what the disk got", async (t) => {
  const f = fixture(t);
  const held = f.add("held");
  put(path.join(held, "dist", "app.js"), "b".repeat(20_000));
  f.add("backed-up");
  f.start();
  f.advance(QUIET_MS);
  const { total } = await f.cleanup.measure();
  // Held outside since the measure, so deleting the folder no longer frees it.
  fs.linkSync(path.join(held, "dist", "app.js"), path.join(f.home, "app.js"));
  const { rm } = fsp;
  let kept = null;
  t.mock.method(fsp, "rm", (file, options) => {
    if (!kept && path.basename(file).startsWith(".pane-cleanup-") && fs.existsSync(path.join(file, "tree", "work")) && fs.readFileSync(path.join(file, "tree", "work"), "utf8").startsWith("backed-up")) {
      kept = path.join(file, "tree");
      throw new Error("backup is busy");
    }
    return rm(file, options);
  });
  const { cleaned } = await f.cleanup.clean();
  assert.equal(cleaned.removed, 2);
  assert.equal(cleaned.freed, total - 20_000 - bytes(kept));
});

test("a press leaves the folder of a pane another running Wink opened, and its record", async (t) => {
  const f = fixture(t);
  const target = f.add("shared");
  f.start();
  f.advance(QUIET_MS);
  await f.cleanup.measure();
  const theirs = { id: "theirs", instance: "second", botId: "bot", label: "worker", cwd: target, tempRoot: f.tempRoot, scratch: null, openedAt: 1, closedAt: null };
  fs.writeFileSync(f.ledger, JSON.stringify([...JSON.parse(fs.readFileSync(f.ledger, "utf8")), theirs]));
  assert.equal((await f.cleanup.clean()).cleaned.removed, 0);
  assert.equal(fs.existsSync(target), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.ledger, "utf8")).filter((row) => row.id === "theirs"), [theirs]);
});

test("a removal cut short comes back when the repository is on another drive, also after a copy cut short", async (t) => {
  const f = fixture(t);
  const target = f.add("cut");
  f.start();
  f.advance(QUIET_MS);
  const { at } = await f.cleanup.measure();
  const { link: hardLink, lstat, copyFile } = fsp;
  const apart = (file) => String(file).startsWith(path.join(f.main, ".git"));
  t.mock.method(fsp, "link", (from, to) => {
    if (apart(from) !== apart(to)) throw Object.assign(new Error("other drive"), { code: "EXDEV" });
    return hardLink(from, to);
  });
  let stopped = false;
  t.mock.method(fsp, "lstat", (file, ...rest) => {
    if (!stopped && file === target && !fs.existsSync(target)) { stopped = true; throw new Error("stopped"); }
    return lstat(file, ...rest);
  });
  const copies = t.mock.method(fsp, "copyFile", async (from, to, ...rest) => {
    if (!apart(to)) return copyFile(from, to, ...rest);
    fs.writeFileSync(to, fs.readFileSync(from).subarray(0, 5));
    throw new Error("stopped again");
  });
  await f.cleanup.clean(at);
  assert.deepEqual([stopped, copies.mock.callCount()], [true, 1]);
  copies.mock.restore();
  f.wake();
  await f.cleanup.clean();
  assert.equal(git(target, "status", "--porcelain"), "");
  assert.equal(fs.readFileSync(path.join(target, "work"), "utf8").startsWith("cut"), true);
  assert.deepEqual(fs.readdirSync(f.worktreeRoot), ["cut"]);
});

test("a measure moves, deletes and records nothing", async (t) => {
  const f = fixture(t);
  f.add("goes");
  put(path.join(f.add("edited"), "file"), "edited");
  Object.assign(f.rows[0], { label: "GONE", scratch: path.join(f.tempRoot, "wink-GONE") });
  f.start();
  f.advance(25 * 60 * MINUTE_MS);
  // Written by another running Wink since this one started.
  fs.writeFileSync(f.ledger, JSON.stringify([...JSON.parse(fs.readFileSync(f.ledger, "utf8")), { id: "theirs", instance: "second", cwd: f.home, tempRoot: f.tempRoot, openedAt: 1, closedAt: null }]));
  const before = [contents(f.worktreeRoot), fs.readFileSync(f.ledger, "utf8")];
  const { rename, rm } = fsp;
  const moved = [];
  t.mock.method(fsp, "rename", (from, to) => { if (from !== to) moved.push(from); return rename(from, to); });
  t.mock.method(fsp, "rm", (file, options) => { moved.push(file); return rm(file, options); });
  assert.ok((await f.cleanup.measure()).total > 0);
  assert.deepEqual(moved, []);
  assert.deepEqual([contents(f.worktreeRoot), fs.readFileSync(f.ledger, "utf8")], before);
  assert.equal(fs.existsSync(path.join(f.home, ".orbit", "cleanup.log")), false);
});

for (const interrupted of [0, 1, 2]) test(`a file saved while git removes the folder comes back with it${["", " at the next press when the way back failed", " when the way back failed twice"][interrupted]}`, async (t) => {
  const f = fixture(t);
  const target = f.add("late");
  f.start();
  f.advance(QUIET_MS);
  // The backup holds the same file under a second name, so a save through any name lands in both.
  const { lstat } = fsp;
  let saved = false;
  t.mock.method(fsp, "lstat", async (file, ...rest) => {
    if (!saved && String(file).includes(".pane-cleanup-") && path.basename(String(file)) === "work" && !fs.existsSync(target)) {
      saved = true;
      fs.writeFileSync(String(file), "late save");
    }
    return lstat(file, ...rest);
  });
  if (interrupted) {
    const { mkdir } = fsp;
    let failed = false;
    t.mock.method(fsp, "mkdir", (file, ...rest) => {
      if (saved && !failed) { failed = true; throw new Error("disk went away"); }
      return mkdir(file, ...rest);
    });
  }
  const { cleaned } = await f.cleanup.clean((await f.cleanup.measure()).at);
  assert.equal(saved, true);
  assert.deepEqual([cleaned.removed, f.warnings.map((error) => error.message)], [0, [interrupted ? "disk went away" : "file saved during cleanup"]]);
  if (interrupted) {
    assert.equal(fs.existsSync(target), false);
    if (interrupted === 2) {
      const { link: hardLink } = fsp;
      const halfway = t.mock.method(fsp, "link", (from, to) => { if (String(to).startsWith(target)) throw new Error("disk went away again"); return hardLink(from, to); });
      f.wake();
      await f.cleanup.clean();
      assert.equal(fs.existsSync(path.join(target, "work")), false);
      halfway.mock.restore();
      f.wake();
    }
    // The saved file is new work, so this press restores the folder and leaves it.
    assert.equal((await f.cleanup.clean()).cleaned.removed, 0);
  }
  assert.equal(fs.readFileSync(path.join(target, "work"), "utf8"), "late save");
});
