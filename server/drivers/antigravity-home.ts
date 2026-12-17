import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { writeFileAtomic } from "../atomic.ts";
import { DATA_DIR } from "../config.ts";
import { antigravityCredentialStore, hasAntigravityToken } from "./antigravity-auth.ts";
import { removeWorkspaceDir } from "../workspace.ts";

const MCP_CONFIG = `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`;

const helperHome = (env: Record<string, string | undefined>, dataDir: string) =>
  join(dataDir, "agy-home", createHash("sha256").update(join(env.HOME || env.USERPROFILE || homedir(), ".gemini")).digest("hex").slice(0, 16));

/** Sign-out removes the helper's token files and session marker. */
export function dropAntigravityHelperToken(env: Record<string, string | undefined>, dataDir = DATA_DIR): void {
  const copy = antigravityCredentialStore({ HOME: helperHome(env, dataDir) });
  for (const path of [...copy.paths, copy.marker]) rmSync(path, { force: true });
}

/** agy home for note helpers, all Wink's own: only agy's sign-in files are copied in. */
export function antigravityHelperHome(env: Record<string, string | undefined>, dataDir = DATA_DIR): string {
  // Older helper homes junctioned the real ~/.gemini; a recursive rm under Electron would empty it.
  removeWorkspaceDir(join(dataDir, "agy-helper"));
  const home = helperHome(env, dataDir);
  const config = join(home, ".gemini", "config", "mcp_config.json");
  let current: string | undefined;
  try {
    current = readFileSync(config, "utf8");
  } catch {}
  if (current !== MCP_CONFIG) {
    mkdirSync(dirname(config), { recursive: true, mode: 0o700 });
    writeFileAtomic(config, MCP_CONFIG, { mode: 0o600 });
  }
  const source = antigravityCredentialStore(env);
  const copy = antigravityCredentialStore({ HOME: home });
  source.paths.forEach((path, i) => {
    if (hasAntigravityToken(path)) {
      mkdirSync(dirname(copy.paths[i]), { recursive: true, mode: 0o700 });
      copyFileSync(path, copy.paths[i]);
    } else rmSync(copy.paths[i], { force: true });
  });
  // The empty marker selects the unified sign-in even when the token lives in the keyring.
  if (existsSync(source.marker)) copyFileSync(source.marker, copy.marker);
  else rmSync(copy.marker, { force: true });
  return home;
}
