import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";

import { createCodex } from "./isolated/codex.mjs";
import { serveSetup } from "./isolated/http.mjs";
import { prepareProfile } from "./isolated/profile.mjs";
import { createSetup } from "./isolated/setup.mjs";

import { registerSetup } from "./session.mjs";
export { takeSetup } from "./session.mjs";

export async function startLiveSetup(root, options) {
  const profile = await prepareProfile(root, options, { spawn });
  const { buildSetup } = await import("./isolated/assets.mjs");
  const assets = await buildSetup(join(root, "setup", "vite"));
  const codex = createCodex(profile);
  const setup = createSetup({
    ...codex,
    async login(signal, show) {
      const success = await codex.login(signal, show);
      signal.throwIfAborted();
      if (success) profile.check({ login: true });
      return success;
    },
  });
  const server = await serveSetup(setup, assets, createServer);
  const session = { root, profile, ready: false };
  registerSetup(profile.provider, session);
  const finished = server.finished.then(done => {
    session.ready = done;
    return done;
  });
  return { ...server, finished, profile: profile.provider };
}
