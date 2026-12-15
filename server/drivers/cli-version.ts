import { cliNotAnswering, type ProviderSnapshot } from "../contracts.ts";
import { cliVersion, execCli, versionFailure } from "../procs.ts";
import { withWslProbeReason } from "../wsl-gate.ts";

type Result = { version: string; failure?: undefined } | { version?: undefined; failure: ProviderSnapshot };

export function checkCliVersion(
  cli: string,
  opts: Parameters<typeof execCli>[2],
  rescan?: boolean,
  search: "first" | "all" = "first",
): Promise<Result> {
  return withWslProbeReason(rescan ? "rescan" : "passive", async () => {
    if (search === "all") {
      return new Promise<Result>((resolve) => cliVersion(cli, opts, (version, failure) =>
        resolve(version ? { version } : { failure: failure ?? cliNotAnswering(cli) })));
    }
    const { err, stdout } = await new Promise<{ err: Error | null; stdout: string }>((resolve) =>
      execCli(cli, ["--version"], opts, (err, stdout) => resolve({ err, stdout })));
    if (err) return { failure: await versionFailure([{ cli, err }], opts) };
    return { version: stdout.trim() };
  });
}
