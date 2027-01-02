import { isWindowsQuote } from "./worker-session.mjs";

export const ACCOUNT_SELECTOR = /^(?:CODEX_HOME|CLAUDE_CONFIG_DIR|GROK_HOME|AGY_HOME)$/i;
// Even a malformed wrapper mentioning Codex must not fall back to an unchecked shell.
export const CODEX_REFERENCE = /\bcodex\b/i;
export const HOME_SELECTOR = /^(?:CODEX_HOME|CODEX_SQLITE_HOME|CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN|GROK_HOME|AGY_HOME|AGY_CLI_FORCE_FILE_TOKEN_STORAGE|MUSE_AUTH_PATH|XDG_CONFIG_HOME|XDG_DATA_HOME|HOME|USERPROFILE)$/i;
export const UNMANAGED_HOME_SELECTOR = /^(?:CODEX_HOME|CODEX_SQLITE_HOME|CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN|GROK_HOME|AGY_HOME|MUSE_AUTH_PATH|XDG_CONFIG_HOME|XDG_DATA_HOME|HOME|USERPROFILE)$/i;
export const CARD_NEXT = "Your card comes next.";
const ENV_PREFIX = /^\s*\$env:(\w+)\s*=\s*('(?:[^']|'')*'|"[^"$`]*"|[^\s;]+)\s*;/i;

/** Parses all leading PowerShell `$env:NAME=VALUE;` assignments before a worker command. */
function parseWorkerEnvPrefixes(command) {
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

const WRAPPER = /^(?:&|\.|cmd|powershell|pwsh|bash|sh|env|iex|invoke-expression|start-process)$/;
const ENGINES = new Set(["claude", "codex", "grok", "muse", "agy", "gemini"]);

function programName(executable) {
  return executable?.split(/[\\/]/).at(-1).replace(/\.(?:exe|cmd|ps1)$/i, "").toLowerCase();
}

export function workerEngine(executable) {
  const name = programName(executable);
  return ENGINES.has(name) ? name : undefined;
}

// Wrappers can construct a command from arguments. Refuse ambiguous launches without listing the wrapper as a helper.
function ambiguousWrapper(program, args) {
  const managed = name => name !== "gemini" && ENGINES.has(name);
  if (/^(?:pnpm|npm|npx|bunx)$/.test(program)) {
    const action = /^\s+(\w+)\b/.exec(args)?.[1].toLowerCase();
    if (action !== "exec") return managed(action);
  } else if (!WRAPPER.test(program)) return false;
  return [/["'`^]/g, /["'`^\\]/g].some(escapes => args.replace(escapes, "").split(/[\s;&|(){}<>=]+/)
    .some(token => [token, token.replace(/^-+\w/, "")].some(name => managed(workerEngine(name)))));
}

const HERE_STRING = /^@(['"])[ \t]*\r?\n/;

// Keep fragment offsets for engine detection and expose the whole shell word at its last fragment.
function* commandParts(rest, windows) {
  let wordStart = 0;
  for (let i = 0; i < rest.length;) {
    const char = rest[i];
    if (/[;&|(){}\r\n]/.test(char)) {
      yield { start: i, end: i + 1, separator: char };
      wordStart = ++i;
      continue;
    }
    if (/\s/.test(char)) { wordStart = ++i; continue; }
    const start = i;
    const here = char === "@" && HERE_STRING.exec(rest.slice(i));
    const quote = here ? here[1] : char === "'" || char === '"' ? char : "";
    let incomplete = false;
    if (here) {
      const close = quote === "'" ? /^['‘’‚‛]@/m : /^["“”„‟]@/m;
      const end = close.exec(rest.slice(i + here[0].length));
      i = end ? i + here[0].length + end.index + 2 : rest.length;
    } else if (quote) {
      i++;
      while (i < rest.length) {
        if (windows && quote === "'" && isWindowsQuote(rest[i]) && isWindowsQuote(rest[i + 1])) i++;
        else if (rest[i] === quote) break;
        else if (quote === '"' && rest[i] === (windows ? "`" : "\\")) i++;
        i++;
      }
      incomplete = i >= rest.length;
      if (!incomplete) i++;
    } else {
      while (i < rest.length && !/[\s"';&|(){}<>]/.test(rest[i])) {
        if (rest[i] === "@" && HERE_STRING.test(rest.slice(i))) break;
        if (rest[i] === (windows ? "`" : "\\")) i++;
        i++;
      }
      if (i === start) i++;
    }
    const word = i >= rest.length || /[\s;&|(){}<>]/.test(rest[i]) ? rest.slice(wordStart, i) : undefined;
    yield { start, end: i, quote, word, incomplete };
  }
}

export function readWorkerCommand(command, windows) {
  const parsed = parseWorkerEnvPrefixes(command);
  const { rest } = parsed;
  if (isEngineSignIn(command)) return { ...parsed, signIn: true };
  const offset = command.trimEnd().length - rest.length;
  let atHead = true;
  let program;
  let segmentArgs = 0;
  let wrapped = false;
  for (const { start, end: i, quote, separator, word, incomplete } of commandParts(rest, windows)) {
    if (incomplete) break;
    if (separator) {
      wrapped ||= ambiguousWrapper(program, rest.slice(segmentArgs, start));
      program = separator === "&" ? "&" : undefined;
      segmentArgs = i;
      atHead = true;
      continue;
    }
    if (atHead && word) {
      const raw = rest.slice(start, i);
      const value = quote ? raw.slice(1, -1) : raw;
      const executable = windows && quote === "'" ? value.replace(/''/g, "'") : value;
      const engine = workerEngine(executable);
      const literal = windows && !!quote && !/[\r\n]/.test(value) && !(quote === '"' && /[$`]/.test(value));
      if (engine) {
        const prefix = rest.slice(0, start).trim();
        const literalPath = literal && /^(?:[a-z]:[\\/]|\\\\)/i.test(executable)
          && /^(?:Set-Location[ \t]+\.[ \t]*;[ \t]*)?&?$/i.test(prefix);
        const direct = literalPath || (!prefix && raw.toLowerCase() === engine);
        const needsCall = literalPath && !prefix.endsWith("&");
        const argsStart = offset + i + /^[ \t]*/.exec(rest.slice(i))[0].length;
        return { ...parsed, head: { engine, executable, start: offset + start, end: offset + i, argsStart, direct, needsCall } };
      }
      if (program !== "&" || !windows || literal || /^[\w.:/\\-]+$/.test(raw)) {
        program = programName(executable);
        segmentArgs = i;
      }
    }
    atHead = false;
  }
  return { ...parsed, wrapped: wrapped || ambiguousWrapper(program, rest.slice(segmentArgs)) };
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

// Join quoted fragments only when reading the target of an environment write.
function providerAssignments(program, args, names) {
  const method = /\bSetEnvironmentVariable$/i.test(program);
  if (!method && !/^(?:set-item|si|new-item|ni|set-content|sc)$/i.test(program)) return;
  const targets = args.replace(/['"][ \t]*\+[ \t]*['"]/g, "").replace(/,[ \t]+/g, ",");
  if (method) {
    const name = /^\s*\(\s*['"]?(\w+)['"]?\s*,/.exec(targets)?.[1];
    if (name && ACCOUNT_SELECTOR.test(name)) names.add(name.toUpperCase());
    return;
  }
  // New-Item can name the variable apart from its drive: -Path Env: -Name CODEX_HOME.
  const creates = /^(?:new-item|ni)$/i.test(program);
  let skipValue = false;
  let readName = false;
  let onDrive = false;
  let child;
  for (const { word: raw, separator } of commandParts(targets, true)) {
    if (separator === "(") continue;
    if (separator) break;
    if (!raw) continue;
    const word = raw.replace(/['"`^]/g, "");
    if (skipValue) { skipValue = false; continue; }
    if (readName) { readName = false; child = word; continue; }
    const named = creates && /^-name(?::(.*))?$/i.exec(word);
    if (named) { child = named[1]; readName = !child; continue; }
    if (/^-value$/i.test(word)) skipValue = true;
    if (/^-[\w-]+$/.test(word) || onDrive) continue;
    for (const path of word.replace(/^-(?:literal)?path:/i, "").split(",")) {
      const name = /^env:[\\/]*(\w+)$/i.exec(path)?.[1];
      if (name && ACCOUNT_SELECTOR.test(name)) names.add(name.toUpperCase());
      onDrive ||= creates && /^env:[\\/]*$/i.test(path);
    }
    if (!onDrive) break;
  }
  if (onDrive && child && ACCOUNT_SELECTOR.test(child)) names.add(child.toUpperCase());
}

function collectAssignments(line, names, nested = false) {
  let position = "head";
  let depth = 0;
  for (const { start, end, quote, separator, word } of commandParts(line, process.platform === "win32")) {
    if (separator) {
      if (separator === "(") depth++;
      if (separator === ")" && --depth < 0 && nested) return;
      position = "head";
      continue;
    }
    // Expandable arguments can execute a subcommand or set a parameter themselves.
    if (quote === '"') {
      const part = line.slice(start, end);
      for (const match of part.matchAll(/(?<![`\\])\$\(/g)) {
        collectAssignments(part.slice(match.index + 2), names, true);
      }
      for (const match of part.matchAll(/(?<![`\\])\$\{(\w+):?=(?!=)/g)) names.add(match[1].toUpperCase());
    }
    if (position === "args" || !word) continue;
    if (position === "head" && word.startsWith("$")) {
      const variable = /^\$\{?env:(\w+)\}?[ \t]*\+?=(?!=)/i.exec(line.slice(end - word.length));
      if (variable) names.add(variable[1].toUpperCase());
    }
    const value = word.replace(/['"‘’“”`^]/g, "");
    if (position === "envOption") { position = "env"; continue; }
    if (position === "env" && /^(?:-u|--unset|-C|--chdir)$/.test(value)) {
      position = "envOption";
      continue;
    }
    if (position !== "head" && value.startsWith("-")) continue;
    if (position === "set" && /^\/[ap]$/i.test(value)) continue;
    const prefix = /^([A-Za-z_]\w*)[ \t]*[+:]?=(?!=)/.exec(position === "head" ? word : value);
    if (prefix) {
      names.add(prefix[1].toUpperCase());
      if (position === "set") position = "args";
      continue;
    }
    if (position === "export") continue;
    const program = programName(value);
    providerAssignments(program, line.slice(end), names);
    position = /^(?:set|export|env)$/.test(program) ? program : "args";
  }
}

export function assignedEnvNames(command) {
  const names = new Set();
  collectAssignments(command.replace(/[`\\]\r?\n/g, ""), names);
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
