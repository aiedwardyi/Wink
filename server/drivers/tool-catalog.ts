export type CatalogTool = { name: string; description: string; inputSchema: object };
type Integration = { command: string; args: string[]; env: Record<string, string> };

// Only tools a user or the worker playbook asks for by name: a lookup is one more model call, and reactions, images and routines (reminders) must stay one call away.
const OPTIONAL = new Set(["create_bot", "create_channel", "generate_image", "call_api", "request_credential", "usage_status", "link_room_fix", "post_to_group", "board_search", "board_post", "wake_me", "web_read"]);

export const CATALOG_TOOLS = [
  {
    name: "find_wink_tool",
    description: `Find a Wink tool that is not loaded: ${[...OPTIONAL].join(", ")}. Pass its name. Read the returned original schema and requirements, then run it with call_wink_tool.`,
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
  },
  {
    name: "call_wink_tool",
    description: "Call a discovered Wink tool by its original name and arguments. Its original validation, permissions and confirmation requirements still apply.",
    inputSchema: { type: "object", properties: { name: { type: "string" }, arguments: { type: "object" } }, required: ["name", "arguments"], additionalProperties: false },
  },
] satisfies CatalogTool[];

/** ORBIT_WINK_TOOL_CATALOG=1 turns the catalog on for any engine, =0 off; unset follows the engine's default. */
export function experimentalAgents(integration: Integration, byDefault = false): Integration {
  const flag = process.env.ORBIT_WINK_TOOL_CATALOG;
  return flag === "1" || (byDefault && flag !== "0")
    ? { ...integration, env: { ...integration.env, OMB_WINK_TOOL_CATALOG: "1" } }
    : integration;
}

/** ORBIT_WINK_RULES_OFF=showImage,replyVoice drops those built-in rule blocks for an eval arm; unset leaves the system text as is. */
export const RULES_OFF_NAMES = ["alwaysReply", "replyVoice", "showImage", "search", "codeFix", "plainWords", "forum", "playbook"] as const;
export type RuleName = (typeof RULES_OFF_NAMES)[number];
// Never offered: dropping any of these changes what a bot remembers or what its owner told it.
export const NEVER_OFF = ["memory", "memoryGuidance", "notes", "asks", "lessons", "repeatMistakes", "aboutYou", "pinnedRules"] as const;
// Text that reads or writes notes or memory; it stays even inside a dropped block.
export const MEMORY_WORDS = /memory|lesson|asks list|repeat-mistakes|project notes|decision notes|old note/i;

export function ruleOff(name: RuleName): boolean {
  return (process.env.ORBIT_WINK_RULES_OFF ?? "").split(",").some((part) => part.trim() === name);
}

export function ruleText(name: RuleName, text: string): string {
  return ruleOff(name) ? "" : text;
}

export function slimStaticText(text: string, driverKind: string): string {
  if (process.env.ORBIT_WINK_STATIC_SLIM !== "1" || !["claudeAgent", "codex"].includes(driverKind)) return text;
  return text.replace(" To create a new image, call generate_image.", "");
}

/** Claude's ToolSearch lists these by name only and loads a schema when the model selects it. */
export function deferOptional<T extends CatalogTool>(tools: readonly T[]): T[] {
  return tools.map((tool) => (OPTIONAL.has(tool.name) ? { ...tool, _meta: { "anthropic/alwaysLoad": false } } : tool));
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function createToolCatalog(eligible: readonly CatalogTool[]) {
  const optional = eligible.filter((tool) => OPTIONAL.has(tool.name));
  return {
    tools: [...eligible.filter((tool) => !OPTIONAL.has(tool.name)), ...(optional.length ? CATALOG_TOOLS : [])],
    find(args: unknown) {
      if (!record(args) || typeof args.query !== "string" || !args.query.trim() || Object.keys(args).some((key) => key !== "query")) return { text: "find_wink_tool needs query: a tool name or action.", isError: true };
      const words = args.query.toLowerCase().split(/[^a-z0-9_]+/).filter(Boolean).map((word) => word.replace(/s$/, ""));
      const tools = words.length ? optional.filter((tool) => words.some((word) => `${tool.name} ${tool.description}`.toLowerCase().includes(word))) : [];
      return { text: JSON.stringify({ tools, requirements: "Follow the original schema, permissions and confirmation requirements." }), isError: false };
    },
    resolve(args: unknown): { name: string; arguments: Record<string, unknown> } | { error: string } {
      if (!record(args) || typeof args.name !== "string" || !record(args.arguments) || Object.keys(args).some((key) => key !== "name" && key !== "arguments")) return { error: "call_wink_tool needs name and an arguments object." };
      const input = args as { name: string; arguments: Record<string, unknown> };
      const tool = optional.find((tool) => tool.name === input.name);
      if (!tool) return { error: `Unavailable Wink tool: ${input.name}` };
      return input;
    },
  };
}

export function originalCatalogCall(name: string, input: unknown, server?: string): { name: string; input: unknown } {
  if (((name.endsWith("call_wink_tool") && server === "agents") || name === "mcp__agents__call_wink_tool") && record(input) && typeof input.name === "string" && OPTIONAL.has(input.name) && record(input.arguments)) {
    return { name: name.slice(0, -"call_wink_tool".length) + input.name, input: input.arguments };
  }
  return { name, input };
}
