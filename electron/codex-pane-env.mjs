// Codex shells see the pane's own environment by name, so no value rides the command line.
export const CODEX_PANE_ENV = ["shell_environment_policy.inherit='all'"];

export function codexConfigArg(arg, next) {
  if (arg === "--config" || arg === "-c") return { value: next, count: 2 };
  const joined = /^(?:--config=|-c=?)(.+)$/.exec(arg);
  return joined ? { value: joined[1], count: 1 } : undefined;
}

export function legacyCodexPaneVar(value) {
  return /^\s*shell_environment_policy\.set\.(ORBIT_(?:PANE|BOT|TEACHER|URL|MSG_AUTH|WEB_AUTH))\s*=/.exec(value)?.[1];
}
