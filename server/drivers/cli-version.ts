import { cliNotAnswering, cliNotFound, type ProviderSnapshot } from "../contracts.ts";
import { cliAbsent, cliVersion, execCli, ScriptPolicyError, timedOut, WslBlockedError } from "../procs.ts";
import { withWslProbeReason } from "../wsl-gate.ts";

type Result = { version: string; failure?: undefined } | { version?: undefined; failure: ProviderSnapshot };

export async function versionFailure(
  cli: string,
  misses: { cli: string; err: Error }[],
  opts: Parameters<typeof execCli>[2],
  blocked?: ProviderSnapshot,
): Promise<ProviderSnapshot> {
  for (const miss of misses) {
    if (miss.err instanceof ScriptPolicyError) return cliNotAnswering("policy");
    if (miss.err instanceof WslBlockedError) return cliNotAnswering("wsl");
    if (timedOut(miss.err)) return cliNotAnswering("timeout");
    const { code } = miss.err as NodeJS.ErrnoException;
    if (code === "EACCES" || code === "EPERM") return cliNotAnswering("denied");
    const optionalWsl = miss.cli === `wsl ${cli.trim()}` && misses[0].cli === cli;
    if (!await cliAbsent(miss.err, miss.cli, opts, optionalWsl)) return cliNotAnswering();
  }
  return blocked ?? (misses.length ? cliNotFound(cli) : cliNotAnswering());
}

export function checkCliVersion(
  cli: string,
  opts: Parameters<typeof execCli>[2],
  rescan?: boolean,
  search: "first" | "all" = "first",
): Promise<Result> {
  return withWslProbeReason(rescan ? "rescan" : "passive", async () => {
    if (search === "all") {
      const result = await new Promise<{ version: string | null; misses: { cli: string; err: Error }[] }>((resolve) =>
        cliVersion(cli, opts, (version, _timedOut, misses = []) => resolve({ version, misses })));
      if (result.version) return { version: result.version };
      return { failure: await versionFailure(cli, result.misses, opts) };
    }
    const { err, stdout } = await new Promise<{ err: Error | null; stdout: string }>((resolve) =>
      execCli(cli, ["--version"], opts, (err, stdout) => resolve({ err, stdout })));
    if (err) return { failure: await versionFailure(cli, [{ cli, err }], opts) };
    return { version: stdout.trim() };
  });
}
