import { BUILTIN_SERVERS, builtinOps } from "./drivers/builtin-ops.ts";
import { GLIMMER_TOOLS } from "./drivers/local-inject.ts";

const actions = new Map([
  ["react", "respond"], ["status", "state"], ["screenshot", "screen image"], ["tap", "touch"],
  ["swipe", "slide"], ["press", "push"], ["click", "select"], ["scroll", "move through"],
]);
const winkTools = new Set([
  ...BUILTIN_SERVERS.flatMap(server => Object.keys(builtinOps(server) ?? {})),
  ...actions.keys(), "import_memory", "wait_for_navigation", "observation_metrics", "press_key", "open_url",
]);

export function heldSpawnText(text: string, ownTools = false): string {
  return ownTools ? text.replaceAll("Your terminal_spawn", "Your worker request")
    .replace(/(Held: this session has not read the worker playbook\.) Call terminal_playbook[^\]\n]*/g, "$1") : text;
}

export function approvalText(text: string): string {
  return text.replace(/(Allow the [^"\n]+ MCP server to run) tool "[^"\n]*"?/g, "$1 this action");
}

export function toolEvidence(text: string): string {
  return text.replace(/(tool: \S+) \(([^)\n]+)\)?/g, (line, ref, name) => GLIMMER_TOOLS.includes(name) ? line : ref);
}

export function toolSummaryLine(line: string, generated: boolean): string {
  if (/^- A\d+\b/.test(line)) return line;
  if (line.includes("[Wink note, automated, not from the person.")) line = heldSpawnText(line, true);
  if (line.startsWith("Evidence: ")) line = toolEvidence(line);
  if (line.startsWith("Blockers: ") || line.includes("[Approval card]")) line = approvalText(line);
  // Tool counts can end mid-line. A quoted delegation result can contain brackets and numbers.
  if (/\[\d+ tool calls?: /.test(line)) {
    line = line.replace(/"(?:[^"\\]|\\.)*(?:"|$)|(?<=tool calls?: |failed: |, )([\w.-]+)(?= \d+\b|$)/g,
      (word, name) => !name || GLIMMER_TOOLS.includes(name) ? word : "other");
  }
  if (!generated) return line;
  // A slash joins alternatives only if every part is a tool name.
  return line.replace(/\b[\w./\\-]+\b/g, token => {
    const names = token.split("/");
    if (!names.every(name => winkTools.has(name) || /^(?:mcp__\w+__|browser_|computer_|dweb_)\w+$/.test(name))) return token;
    return names.map(name => name.replace(/^mcp__.+?__/, "").split("_").map(part => actions.get(part) ?? part).join(" ")).join("/");
  });
}
