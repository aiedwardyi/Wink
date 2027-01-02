// The release channel Grok was installed from. Its installer reads GROK_CHANNEL, defaults to stable,
// and saves alpha or enterprise under [cli] in ~/.grok/config.toml.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const CHANNELS = new Set(["stable", "alpha", "enterprise"]);

/** Null for a channel the installer would refuse. */
export function grokChannel(env: Record<string, string | undefined> = process.env): string | null {
  if (env.GROK_CHANNEL !== undefined) return CHANNELS.has(env.GROK_CHANNEL) ? env.GROK_CHANNEL : null;
  let text = "";
  try {
    text = readFileSync(join(homedir(), ".grok", "config.toml"), "utf8");
  } catch {
    return "stable";
  }
  let cli = false;
  for (const line of text.split(/\r?\n/)) {
    const section = /^\s*\[([^\]]+)\]\s*(#.*)?$/.exec(line);
    if (section) cli = section[1]!.trim() === "cli";
    const channel = cli && /^\s*channel\s*=\s*"([^"]*)"/.exec(line);
    if (channel) return CHANNELS.has(channel[1]!) ? channel[1]! : null;
  }
  return "stable";
}
