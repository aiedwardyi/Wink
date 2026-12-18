import * as nodeModule from "node:module";
import { join } from "node:path";

type Enable = (directory: string) => { status: number };

// V8 keeps the harness's compiled code under userData, so a start after the first skips most of the parse.
export function enableHarnessCompileCache(env: NodeJS.ProcessEnv, enable: Enable | undefined = nodeModule.enableCompileCache): boolean {
  if (env.OMB_PACKAGED !== "1" || !env.OMB_USER_DATA || !enable) return false;
  const { ENABLED, ALREADY_ENABLED } = nodeModule.constants.compileCacheStatus;
  try {
    const { status } = enable(join(env.OMB_USER_DATA, "compile-cache"));
    return status === ENABLED || status === ALREADY_ENABLED;
  } catch {
    return false;
  }
}
