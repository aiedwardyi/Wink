export const ACCOUNT_SELECTOR = /^(?:CODEX_HOME|CLAUDE_CONFIG_DIR|GROK_HOME|AGY_HOME)$/i;
export const HOME_SELECTOR = /^(?:CODEX_HOME|CODEX_SQLITE_HOME|CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN|GROK_HOME|AGY_HOME|AGY_CLI_FORCE_FILE_TOKEN_STORAGE|MUSE_AUTH_PATH|XDG_CONFIG_HOME|XDG_DATA_HOME|HOME|USERPROFILE)$/i;
export const UNMANAGED_HOME_SELECTOR = /^(?:CODEX_HOME|CODEX_SQLITE_HOME|CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN|GROK_HOME|AGY_HOME|MUSE_AUTH_PATH|XDG_CONFIG_HOME|XDG_DATA_HOME|HOME|USERPROFILE)$/i;
const ENV_PREFIX = /^\s*\$env:(\w+)\s*=\s*('(?:[^']|'')*'|"[^"$`]*"|[^\s;]+)\s*;/i;

/** Parses all leading PowerShell `$env:NAME=VALUE;` assignments before a worker command. */
export function parseWorkerEnvPrefixes(command) {
  let rest = command.trim();
  const prefixes = [];
  for (let match = ENV_PREFIX.exec(rest); match; match = ENV_PREFIX.exec(rest)) {
    const raw = match[2];
    const value = raw.startsWith("'") ? raw.slice(1, -1).replace(/''/g, "'") : raw.replace(/^"|"$/g, "");
    prefixes.push({ name: match[1].toUpperCase(), value });
    rest = rest.slice(match[0].length);
  }
  return { prefixes, rest };
}

// Only discard literals when the entire line is a direct command with plain arguments.
function literalPrompt(command) {
  const start = /^(?:\$env:AGY_CLI_DISABLE_AUTO_UPDATE=(['"]?)(?:true|false|1|0)\1;[ \t]*)?(?:agy|claude|codex|grok|muse|echo)(?=[ \t])/i.exec(command);
  if (!start || (process.platform !== "win32" && command.includes("`"))) return false;
  const argument = /[ \t]+(?:'(?:[^'‘’‚‛]|'')*'|"(?:[^"`“”„‟$\\]|`\$|\$(?![({[])|\\(?!"))*"|`\$env:\w+(?:=[\w.-]+)?|[\w./:-]+)(?=[ \t]|$)/iy;
  let offset = start[0].length;
  while (offset < command.length) {
    argument.lastIndex = offset;
    if (!argument.test(command)) {
      const rest = command.slice(offset);
      const here = /^[ \t]+@'[ \t]*\r?\n/.exec(rest);
      if (!here || process.platform !== "win32") return false;
      const end = /^['‘’‚‛]@/m.exec(rest.slice(here[0].length));
      return !!end && here[0].length + end.index + 2 === rest.length;
    }
    offset = argument.lastIndex;
  }
  return true;
}

// A prompt or a second command on the same line still needs worker checks.
export function isEngineSignIn(command) {
  const line = command.trim().replace(/^\$env:(?:AGY_CLI_DISABLE_AUTO_UPDATE|MUSE_NO_AUTO_UPDATE)[ \t]*=[ \t]*(['"]?)(?:true|false|1|0)\1[ \t]*;[ \t]*/i, "");
  const [engine, ...args] = line.split(/[ \t]+/);
  const action = args.join(" ");
  switch (engine.toLowerCase().replace(/\.(?:exe|cmd|ps1)$/, "")) {
    case "claude": return /^auth (?:login(?: --(?:claudeai|console|no-browser|paste))?|status(?: --(?:json|text))?|logout)$/.test(action);
    case "codex": return /^(?:login(?: (?:status|--(?:device-auth|with-api-key|no-browser|paste)))?|logout)$/.test(action);
    case "agy": return /^(?:login(?: --(?:status|no-browser|paste))?|acp --login|logout)$/.test(action);
    case "grok":
    case "muse": return /^(?:login(?: --(?:device-auth|no-browser|paste))?|status|logout)$/.test(action);
    default: return false;
  }
}

export function assignedEnvNames(command) {
  const names = new Set();
  const line = command.trim();
  if (literalPrompt(line) || /^echo[ \t]+\$env:\w+$/i.test(line)) return names;
  // Quoting can form a command or assignment argument, including inside an expandable string.
  const joined = line.replace(/['"]\s*\+\s*['"]/g, "").replace(/[`\\]\r?\n/g, "").replace(/['"‘’“”`\\^]/g, "");
  for (const text of [line, joined]) {
    for (const match of text.matchAll(/\b[A-Za-z_]\w*/g)) {
      const name = match[0].toUpperCase();
      if (ACCOUNT_SELECTOR.test(name) || /^\}?\s*\+?=(?!=)/.test(text.slice(match.index + name.length))) names.add(name);
    }
  }
  return names;
}

export function hasAccountSelectorAssignment(command, selectors = ACCOUNT_SELECTOR) {
  const names = assignedEnvNames(command);
  if (selectors instanceof RegExp) {
    for (const name of names) if (selectors.test(name)) return true;
    return false;
  }
  const wanted = new Set(selectors.map((name) => name.toUpperCase()));
  for (const name of names) if (wanted.has(name)) return true;
  return false;
}
