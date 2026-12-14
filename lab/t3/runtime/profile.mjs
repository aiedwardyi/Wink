import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { checkBinary, checkHome, config, directory, liveProvider } from "./live-host.mjs";

function requireSafe(condition) {
  if (!condition) throw new Error("Invalid staged Codex profile");
}

export function createProfile(root, provider, setup) {
  const live = liveProvider(root, provider);
  const { tools, binaryPath, model, digest } = live;
  if (setup) requireSafe(setup.sha256 === digest);
  const rootId = directory(root);
  const staged = readdirSync(root).length !== 0;
  directory(root, staged ? ["tools"] : []);
  requireSafe(staged || setup);
  let binary = staged ? checkBinary(tools, binaryPath) : undefined;

  const home = join(root, "home");
  const homePath = join(home, "codex");
  const env = Object.freeze({ CODEX_HOME: homePath, CODEX_SQLITE_HOME: join(homePath, "state") });
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(homePath, { mode: 0o700 });
  writeFileSync(join(homePath, "config.toml"), config, { flag: "wx", mode: 0o600 });
  const homeId = directory(home);
  const codexId = directory(homePath);
  const settings = checkHome(homePath).id;
  let auth;

  function check({ installed = Boolean(binary), login = false, starting = false } = {}) {
    directory(dirname(root));
    const entries = setup ? ["home", "setup"] : ["home"];
    if (installed) entries.push("tools");
    requireSafe(directory(root, entries) === rootId);
    if (setup) directory(join(root, "setup"));
    requireSafe(directory(home, starting ? undefined : ["codex"]) === homeId);
    if (starting) {
      directory(join(home, "work"), []);
      directory(join(home, "bin"), []);
      directory(join(home, "t3"));
      directory(join(home, "t3/userdata"));
    }
    requireSafe(directory(homePath) === codexId);
    const current = checkHome(homePath);
    requireSafe(current.id === settings);
    if (login) requireSafe(!auth && current.auth);
    else requireSafe(current.auth === auth);
    if (installed) {
      const id = checkBinary(tools, binaryPath);
      requireSafe(!binary || binary === id);
      binary = id;
    }
    if (login) auth = current.auth;
    return installed;
  }

  return {
    live, home, homePath, env, provider: Object.freeze({ binaryPath, model }), check,
    prepareHost() {
      requireSafe(binary && (!setup || auth));
      check();
      return live;
    },
  };
}
