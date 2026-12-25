// A shell command's exit code, where the engine reports one: Claude's Bash result, Codex's commandExecution and Grok's Bash output.
// Only test, build, lint and typecheck runs are reported: for a search or a compare, a failing exit is often the answer the bot wanted.
import { createHash } from "node:crypto";

import { z } from "zod";

import { redactPreview } from "../tool-detail.ts";

type ShellExit = { shell?: { command: string; key: string; exitCode: number }; pr?: string };

const CHECK_MAX = 60;
const FIRST_WORDS = 4;
const EXIT = /^Exit code (\d+)/;
// The CLI moves a long or interrupted command to the background and says so in its result; nobody saw that run end.
const BACKGROUND = /\b(?:(?:running in|moved to) (?:the )?background|manually backgrounded)\b/i;
const SHELLS = /^(?:pwsh|powershell|cmd|bash|sh|zsh)$/i;
const SCRIPT_FLAG = /^(?:-command|-c|-lc|[/]c|[/]s[/]c)$/i;
// A word kept for the row: no quotes, variables, redirects or globs, so no message text, file contents or substitutions.
const PLAIN = /^[\w@%+=:,.\/\\~^-]+$/;
// A word that is or may introduce a secret ends the kept words.
const SECRETISH = /key|secret|token|pass|auth|cred|cookie|session|sig|^-(?:u|p.*|h|b|e)$|^--(?:user|header|env)\b/i;
const ASSIGNMENT = /^[A-Za-z_]\w*=/;
const ENV = /^(?:env|cross-env)$/i;
// Past a quote, backtick, substitution or heredoc the line may be message or file text: no word after one is read.
const QUOTED = /["'`]|\$\(|<</;
const MOVES = /^(?:cd|chdir|pushd|popd|set-location|sl)$/i;
// Programs whose words may name a build or a test without running one.
const NOT_RUNS = new Set(["grep", "rg", "egrep", "fgrep", "findstr", "find", "ls", "dir", "test", "[", "[[", "diff", "cmp", "fc", "git", "cat", "type", "head", "tail", "less", "more", "echo", "printf", "which", "where", "select-string", "get-childitem", "get-content", "test-path", "wc", "sed", "awk", "curl", "wget", "gh", "cp", "mv", "rm", "del", "mkdir", "touch", "code", "start", "open", "explorer", "sort", "uniq", "xargs", "tee"]);
const RUN_WORD = /^(?:[\w-]+:)?(?:test|tests|build|lint|typecheck|type-check|tsc|check|vet|vitest|jest|pytest|mocha|eslint|oxlint|ruff|mypy|pyright|flake8|pylint|clippy|rspec|phpunit|ctest|knip|biome|playwright|tox|cypress|ava|unittest|nextest|gradle|gradlew|mvn|msbuild|xcodebuild|make|ninja)(?:[:._-][\w:.-]*)?$/i;

const base = (word: string) => word.replace(/^.*[\\/]/, "").replace(/\.(?:exe|cmd|bat|ps1|sh|mjs|cjs|js|ts|py)$/i, "").toLowerCase();
const unquote = (text: string) => /^(["'])(.*)\1$/.exec(text)?.[2] ?? text;

/** The script a shell launcher runs, as Codex on Windows wraps each command: "...\\pwsh.exe" -Command "cd x; pnpm test". */
function unwrap(command: string): string {
  const first = /^(?:"([^"]+)"|'([^']+)'|(\S+))\s*/.exec(command);
  if (!first || !SHELLS.test(base(first[1] ?? first[2] ?? first[3]!))) return command;
  let rest = command.slice(first[0].length);
  for (let flag = /^(\S+)\s*/.exec(rest); flag?.[1]!.startsWith("-") || flag?.[1]!.startsWith("/"); flag = /^(\S+)\s*/.exec(rest)) {
    rest = rest.slice(flag[0].length);
    if (SCRIPT_FLAG.test(flag[1]!)) break;
  }
  return unquote(rest.trim());
}

/** The words a row may keep from one step of a command line: its program and the plain words after it, up to the first that is not plain or may carry a secret. */
function plainWords(step: string): string[] {
  const words = step.trim().split(" ").filter((word) => word && !ASSIGNMENT.test(word));
  while (words.length && ENV.test(base(words[0]!))) words.shift();
  const kept: string[] = [];
  for (const word of words) {
    if (!PLAIN.test(word) || SECRETISH.test(word) || redactPreview(word) !== word) break;
    kept.push(word);
  }
  return kept;
}

const isRun = (words: string[]) => words.length > 0 && !NOT_RUNS.has(base(words[0]!)) && !MOVES.test(words[0]!)
  && words.slice(0, FIRST_WORDS).some((word, i) => !word.includes("://") && RUN_WORD.test(i ? base(word).replace(/^-+/, "") : base(word)));

/** A test, build, lint or typecheck run's short name for its row (its program and first plain words, scrubbed and cut to the chat chip's 60 characters) and a key for the whole scrubbed command; undefined for any other command. */
function shellRun(command: string): { command: string; key: string } | undefined {
  const line = command.replace(/\s+/g, " ").trim();
  const script = unwrap(line), quoted = QUOTED.exec(script)?.index;
  const words = script.slice(0, quoted).split(/&&|\|\||[;|]/).map(plainWords).find(isRun);
  if (!words) return undefined;
  const short = redactPreview(words.join(" ")).slice(0, CHECK_MAX).trim();
  return { command: short, key: createHash("sha256").update(redactPreview(line)).digest("hex").slice(0, 32) };
}

const OPENS_PR = /\bgh(?:\.exe)?\s+pr\s+create\b/i;
const PR_LINK = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;

const exit = (command: string, exitCode: number, output = ""): ShellExit => {
  const run = shellRun(command), pr = exitCode === 0 && OPENS_PR.test(command) ? output.match(PR_LINK)?.at(-1) : undefined;
  const seen: ShellExit = {};
  if (run) seen.shell = { ...run, exitCode };
  if (pr) seen.pr = pr;
  return seen;
};

/** Claude's Bash: 0 unless the result is an error, whose first line the CLI writes as "Exit code N"; a background start or move, a timeout or a refusal has none. */
export function claudeShell(name: string, input: unknown, isError: boolean, output: string): ShellExit {
  if (name !== "Bash" || !input || typeof input !== "object" || BACKGROUND.test(output.slice(0, 400))) return {};
  const { command, run_in_background: background } = input as Record<string, unknown>;
  const code = isError ? EXIT.exec(output)?.[1] : "0";
  return typeof command === "string" && command.trim() && background !== true && code !== undefined ? exit(command, Number(code), output) : {};
}

export function codexShell(item: { type: string; command?: string | null; exitCode?: number | null; status?: string; aggregatedOutput?: string | null }): ShellExit {
  return item.type === "commandExecution" && item.command?.trim() && typeof item.exitCode === "number" && item.status !== "declined" ? exit(item.command, item.exitCode, item.aggregatedOutput ?? "") : {};
}

const grokBash = z.object({
  rawInput: z.object({ command: z.string() }),
  rawOutput: z.object({ type: z.literal("Bash"), exit_code: z.number(), output_for_prompt: z.string().optional().catch(undefined) }),
});

export function grokShell(call: { rawInput?: unknown; rawOutput?: unknown }): ShellExit {
  const parsed = grokBash.safeParse(call);
  return parsed.success ? exit(parsed.data.rawInput.command, parsed.data.rawOutput.exit_code, parsed.data.rawOutput.output_for_prompt) : {};
}
