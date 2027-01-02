import { dirname } from "node:path";

import type { InstanceConfigMap } from "./contracts.ts";
import { grokHome } from "./drivers/acp/grok.ts";
import { museAuthPath } from "./drivers/acp/muse.ts";
import { geminiDir } from "./drivers/antigravity-auth.ts";
import { claudeConfigDir } from "./drivers/claude.ts";
import { codexHome } from "./drivers/codex-catalog.ts";

/** Every folder an engine keeps its sign-in in: this PC's own, each configured engine's and each added account's. */
export function signInFolders(instances: InstanceConfigMap = {}): string[] {
  const rows = Object.values(instances);
  const homes = [{}, ...rows.map((row) => row.environment)].flatMap((own) => {
    const env = { ...process.env, ...own };
    return [claudeConfigDir(env), codexHome(env), grokHome(env), dirname(museAuthPath(env)), geminiDir(env)];
  });
  return [...new Set([...homes, ...rows.flatMap((row) => row.account?.home ?? [])])];
}
