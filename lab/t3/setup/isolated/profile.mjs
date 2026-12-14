import { basename, dirname, join, resolve } from "node:path";

import { scratch } from "../../runtime/release.mjs";

const tools = join(scratch, "tools");
const binaryPath = join(tools, "codex.exe");
const args = [
  "app-server", "-c", "cli_auth_credentials_store='file'", "-c", "forced_login_method='chatgpt'",
  "-c", "analytics.enabled=false", "-c", "check_for_update_on_startup=false",
];

function requireSafe(condition) {
  if (!condition) throw new Error("Invalid isolated Codex setup");
}

export async function prepareProfile(root, { provider, sha256, stage }, io) {
  requireSafe(typeof root === "string" && root === resolve(root) && dirname(root) === scratch &&
    /^[a-z0-9_-]+$/i.test(basename(root)) && basename(root).toLowerCase() !== "tools");
  requireSafe(provider?.binaryPath === binaryPath && Object.keys(provider).length === 2 &&
    typeof provider.model === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(provider.model));
  requireSafe(typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256));
  requireSafe(stage === undefined || typeof stage === "function");
  const approved = Object.freeze({ binaryPath, model: provider.model });
  const homePath = join(root, "codex");
  const home = join(root, "setup");
  const cwd = join(home, "work");
  const env = {
    SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, PATH: join(home, "bin"),
    APPDATA: join(home, "app"), LOCALAPPDATA: join(home, "local"), TEMP: join(home, "tmp"),
    TMP: join(home, "tmp"), CODEX_HOME: homePath, CODEX_SQLITE_HOME: join(homePath, "state"),
    DO_NOT_TRACK: "1", CI: "1", NO_COLOR: "1",
  };

  const stat = path => io.fs.lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  async function directory(path) {
    const info = await io.fs.lstat(path);
    requireSafe(info.isDirectory() && !info.isSymbolicLink() && await io.fs.realpath(path) === path);
  }
  async function checkRoot() {
    await directory(scratch);
    await directory(root);
  }
  async function file(path) {
    const info = await stat(path);
    if (!info) return false;
    requireSafe(info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && await io.fs.realpath(path) === path);
    return info;
  }
  async function installed() {
    await checkRoot();
    if (!await stat(tools)) return false;
    await directory(tools);
    return file(binaryPath);
  }

  await checkRoot();
  const entries = await io.fs.readdir(root);
  if (!entries.length) await io.fs.mkdir(homePath, { mode: 0o700 });
  else if (entries.some(name => name !== "codex")) {
    const work = join(root, "work");
    const userdata = join(root, "t3", "userdata");
    const path = join(userdata, "settings.json");
    for (const dir of [work, join(root, "t3"), userdata]) await directory(dir);
    requireSafe(!(await io.fs.readdir(work)).length && await file(path));
    let settings;
    try { settings = JSON.parse(await io.fs.readFile(path, "utf8")); }
    catch { throw new Error("Cannot read isolated T3 settings"); }
    const codex = settings.providerInstances?.codex;
    const selection = settings.defaultModelSelection;
    requireSafe(codex?.driver === "codex" && codex.enabled === true && codex.config?.binaryPath === binaryPath &&
      codex.config.homePath === homePath && selection?.instanceId === "codex" && selection.model === approved.model);
  }
  await directory(homePath);
  requireSafe((await io.fs.readdir(homePath)).length === 0);
  const folders = [home, env.PATH, env.APPDATA, env.LOCALAPPDATA, env.TEMP, cwd];
  for (const path of folders) await io.fs.mkdir(path, { mode: 0o700 });

  async function launch(signal, signingIn) {
    const before = await installed();
    if (!before) return null;
    for (const path of [homePath, ...folders]) await directory(path);
    requireSafe(!(await io.fs.readdir(cwd)).length);
    const state = env.CODEX_SQLITE_HOME;
    if (await stat(state)) await directory(state);
    for (const name of ["config.toml", ".env"]) requireSafe(!await stat(join(homePath, name)));
    await file(join(homePath, "auth.json"));
    signal.throwIfAborted();
    await io.verify(binaryPath, sha256);
    const after = await installed();
    requireSafe(after && ["dev", "ino", "size", "ctimeMs"].every(key => before[key] === after[key]));
    signal.throwIfAborted();
    return io.spawn(binaryPath, args, {
      cwd, env, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
      timeout: signingIn ? 15 * 60_000 : 8_000,
    });
  }

  return {
    homePath, launch,
    stage: stage && (async signal => {
      requireSafe(!await installed());
      signal.throwIfAborted();
      await stage(approved, signal);
    }),
  };
}
