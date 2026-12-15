import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";

import { createCodex } from "./isolated/codex.mjs";
import { serveSetup } from "./isolated/http.mjs";
import { prepareProfile } from "./isolated/profile.mjs";
import { createSetup } from "./isolated/setup.mjs";

const sessions = new WeakMap();

// Only the exact object returned to the parent can reopen the prepared home.
export function takeSetup(root, provider) {
  const session = sessions.get(provider);
  if (!session) return;
  if (root !== session.root || !session.ready) throw new Error("Unverified Codex setup");
  session.ready = false;
  return session.profile;
}

export async function startLiveSetup(root, options) {
  const profile = await prepareProfile(root, options, { spawn });
  // Resolve at runtime so the desktop server never bundles the lab's Vite toolchain.
  const { buildSetup } = await import(new URL("./isolated/assets.mjs", import.meta.url).href);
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
  sessions.set(profile.provider, session);
  const finished = server.finished.then(done => {
    session.ready = done;
    return done;
  });
  return { ...server, finished, profile: profile.provider };
}
