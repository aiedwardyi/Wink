// Preloaded with --import into a harness boot: Install on an AI runs no installer. It goes on until Cancel, or ends at
// once and answers when INSTALL_GATES has a file with the AI's name. The AI's command is "made-up-" and that name.
// With a file "no-git" there, Git installs beside an AI that uses it, as on a PC without Git.
import { existsSync } from "node:fs";
import { join } from "node:path";

import { WITH_GIT } from "../../shared/provider-update.ts";
import { ProviderUpdates, type InstallOutcome } from "../provider-updates.ts";

const answers = new Set<string>();
const install = ProviderUpdates.prototype.install;
ProviderUpdates.prototype.install = function (this: ProviderUpdates, ...press) {
  // SAFETY: the hook replaces the installer, probe and PATH edit the server was built with.
  Object.assign((this as unknown as { deps: object }).deps, {
    userPath: async () => {},
    probe: async (cli: string) => answers.has(cli) ? "1.0.0" : null,
    install: async (kind: string, _command: string, run: { signal: AbortSignal }): Promise<InstallOutcome> => {
      if (existsSync(join(process.env.INSTALL_GATES!, kind))) answers.add("made-up-" + kind);
      else await new Promise((resolve) => run.signal.addEventListener("abort", resolve, { once: true }));
      return { code: 0, output: "" };
    },
  });
  install.apply(this, press);
  if (WITH_GIT.has(press[0]) && existsSync(join(process.env.INSTALL_GATES!, "no-git"))) install.call(this, "git", "made-up-git", "made-up");
};
