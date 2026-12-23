// Preloaded with --import into a harness boot: Update on an AI installs the fake install of that AI under
// ENGINE_UPDATE_HOME (1.0.0, then 2.0.0) instead of running its installer, and probes the fake's version.
import { ProviderUpdates } from "../provider-updates.ts";
import { fakeEngineInstall, type FakeKind } from "./fake-engine-install.ts";

const home = process.env.ENGINE_UPDATE_HOME!;
const check = ProviderUpdates.prototype.check;
ProviderUpdates.prototype.check = function (this: ProviderUpdates, row, apply) {
  // SAFETY: the harness only sends the five built-in AIs the fake installs.
  const engine = fakeEngineInstall(row.driverKind as FakeKind, home, "1.0.0");
  // SAFETY: the hook replaces the installer, release feed and probe the server was built with.
  Object.assign((this as unknown as { deps: object }).deps, {
    latest: async () => "2.0.0", probe: async () => engine.version(), install: async () => engine.install("2.0.0"),
  });
  return check.call(this, { ...row, cli: undefined, cliDefault: engine.cli, snapshot: { state: "available", version: "1.0.0" },
    install: { command: { win32: "fake", darwin: "fake", linux: "fake" } } }, apply);
};
