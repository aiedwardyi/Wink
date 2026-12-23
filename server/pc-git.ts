import { providerVersion } from "../shared/provider-update.ts";
import { gitMissing } from "./harness-playbook.ts";
import { GIT_BESIDE, GIT_INSTALL, PROBE_TIMEOUT, probeProvider, type ProviderUpdates } from "./provider-updates.ts";

/** Whether this PC has a Git that works, and the one place that installs it. Windows only: on a Mac even asking for its version opens a window. */
export function createPcGit(updates: Pick<ProviderUpdates, "pending" | "install" | "wanted" | "firstInstalls">, probe = probeProvider, missing = gitMissing, platform: NodeJS.Platform = process.platform) {
  const windows = platform === "win32";
  // One that is there but does not answer helps nobody: known from its last check.
  let broken = false;
  const check = async () => {
    if (!windows || missing()) { broken = false; return; }
    const version = await probe("git");
    broken = version !== PROBE_TIMEOUT && !providerVersion(version);
  };
  const absent = () => windows && (missing() || broken);
  const install = () => updates.install("git", "git", broken ? GIT_BESIDE : GIT_INSTALL);
  return {
    check,
    /** For every hint to a bot: there is no Git, and nothing installs it now. */
    hint: () => absent() && !updates.pending("git"),
    installed: () => { broken = false; },
    /** Beside an AI that uses it, which never waits for the answer of a Git that is there. */
    async beside(kind: string) {
      if (!windows) return;
      if (missing()) return install();
      await check();
      if (broken && updates.wanted(kind)) install();
    },
    async again() {
      if (updates.pending("git")) return;
      await check();
      if (absent()) install();
    },
    /** What a window shows of the first installs: a Git that failed is no news once Git is there. */
    shown() {
      const installs = updates.firstInstalls();
      if (installs.git?.status === "failed" && !absent()) installs.git = { status: "installed", lines: [] };
      return installs;
    },
  };
}
