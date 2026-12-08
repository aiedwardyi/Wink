import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CODE_FIX_INSTRUCTIONS } from "../code-fix-rules.ts";
import { TASK_ASKS_PROMPT } from "../task-asks.ts";
import { CATALOG_TOOLS, createToolCatalog, experimentalAgents, MEMORY_WORDS, NEVER_OFF, originalCatalogCall, ruleOff, RULES_OFF_NAMES, ruleText, slimStaticText } from "./tool-catalog.ts";

const core = ["update_task_state", "ask_user", "list_bots", "ask_bot", "delegate_bot", "check_delegation", "wait_delegation", "set_keep_going", "react", "show_image", "list_routines", "propose_routine", "propose_routine_action"];
const optional = ["create_bot", "create_channel", "generate_image", "call_api", "request_credential", "usage_status"];
const tools = [...core, ...optional, "report_issue", "verify_site"].map((name) => ({ name, description: `${name} requirements`, inputSchema: { type: "object", properties: {} } }));

afterEach(() => vi.unstubAllEnvs());

describe("tool catalog", () => {
  it("keeps both experimental switches independent and off by default", () => {
    vi.stubEnv("ORBIT_WINK_TOOL_CATALOG", "");
    vi.stubEnv("ORBIT_WINK_STATIC_SLIM", "");
    const integration = { command: "node", args: ["proxy"], env: { OMB_COMMS_TOKEN: "fixture" } };
    const text = "Memory and task instructions. To create a new image, call generate_image.";
    expect(experimentalAgents(integration)).toBe(integration);
    expect(slimStaticText(text, "claudeAgent")).toBe(text);
    vi.stubEnv("ORBIT_WINK_STATIC_SLIM", "1");
    expect(slimStaticText(text, "claudeAgent")).toBe("Memory and task instructions.");
    expect(experimentalAgents(integration)).toBe(integration);
    vi.stubEnv("ORBIT_WINK_STATIC_SLIM", "");
    vi.stubEnv("ORBIT_WINK_TOOL_CATALOG", "1");
    expect(slimStaticText(text, "codex")).toBe(text);
    expect(experimentalAgents(integration).env).toEqual({ ...integration.env, OMB_WINK_TOOL_CATALOG: "1" });
    expect(integration.env).not.toHaveProperty("OMB_WINK_TOOL_CATALOG");
  });

  it("is on by default where the engine asks for it, until the switch says 0", () => {
    const integration = { command: "node", args: ["proxy"], env: {} };
    vi.stubEnv("ORBIT_WINK_TOOL_CATALOG", "");
    expect(experimentalAgents(integration, true).env).toEqual({ OMB_WINK_TOOL_CATALOG: "1" });
    vi.stubEnv("ORBIT_WINK_TOOL_CATALOG", "0");
    expect(experimentalAgents(integration, true)).toBe(integration);
  });

  it("keeps reactions, images shown and routines loaded, and names every folded tool in the finder", () => {
    const names = createToolCatalog(tools).tools.map((tool) => tool.name);
    for (const name of ["react", "show_image", "list_routines", "propose_routine", "propose_routine_action", "update_task_state", "ask_user", "set_keep_going"]) expect(names).toContain(name);
    for (const name of optional) {
      expect(names).not.toContain(name);
      expect(CATALOG_TOOLS[0].description).toContain(name);
    }
  });

  it.each(["acp", "grokAgent", "museAgent", "boxAgent"])("preserves %s static instructions", (kind) => {
    vi.stubEnv("ORBIT_WINK_STATIC_SLIM", "1");
    const text = " To create a new image, call generate_image.";
    expect(slimStaticText(text, kind)).toBe(text);
  });

  it("keeps core and gated tools eager with their original definitions", () => {
    const catalog = createToolCatalog(tools);
    expect(catalog.tools.map((tool) => tool.name)).toEqual([...core, "report_issue", "verify_site", "find_wink_tool", "call_wink_tool"]);
    for (const tool of tools.filter((tool) => !optional.includes(tool.name))) expect(catalog.tools).toContain(tool);
  });

  it("fits the serialized pair and prefixed names inside 1200 UTF-16 units", () => {
    expect(JSON.stringify(CATALOG_TOOLS).length).toBeLessThanOrEqual(1200);
    expect(JSON.stringify(CATALOG_TOOLS.map((tool) => ({ ...tool, name: `mcp__agents__${tool.name}` }))).length).toBeLessThanOrEqual(1200);
  });

  it.each(optional)("discovers and routes %s with its original arguments", (name) => {
    const catalog = createToolCatalog(tools);
    const discovery = JSON.parse(catalog.find({ query: name }).text);
    expect(discovery.tools).toContainEqual(tools.find((tool) => tool.name === name));
    expect(discovery.requirements).toContain("confirmation requirements");
    const args = { original: "value" };
    expect(catalog.resolve({ name, arguments: args })).toEqual({ name, arguments: args });
  });

  it("does not expose or unlock tools outside the eligible optional set", () => {
    const catalog = createToolCatalog(tools.filter((tool) => tool.name === "call_api" || core.includes(tool.name)));
    expect(JSON.parse(catalog.find({ query: "create_bot" }).text).tools).toEqual([]);
    expect(catalog.resolve({ name: "create_bot", arguments: {} })).toHaveProperty("error");
    expect(catalog.resolve({ name: "call_api", arguments: {} })).toEqual({ name: "call_api", arguments: {} });
    expect(createToolCatalog([]).tools).toEqual([]);
  });

  it.each(["find_wink_tool", "call_wink_tool", "ask_user", "react", "propose_routine", "__proto__", "constructor", "missing"])("rejects gateway target %s", (name) => {
    expect(createToolCatalog(tools).resolve({ name, arguments: {} })).toHaveProperty("error");
  });

  it.each([null, [], {}, { name: "create_bot", arguments: [] }, { name: "create_bot", arguments: {}, fromBotId: "other" }])("rejects invalid gateway arguments %j", (args) => {
    expect(createToolCatalog(tools).resolve(args)).toHaveProperty("error");
  });

  it("preserves original-tool audit names and inputs", () => {
    const input = { name: "generate_image", arguments: { prompt: "A fixture" } };
    expect(originalCatalogCall("mcp__agents__call_wink_tool", input)).toEqual({ name: "mcp__agents__generate_image", input: input.arguments });
    expect(originalCatalogCall("call_wink_tool", input, "agents")).toEqual({ name: "generate_image", input: input.arguments });
    expect(originalCatalogCall("call_wink_tool", input, "other")).toEqual({ name: "call_wink_tool", input });
    expect(originalCatalogCall("other__call_wink_tool", input)).toEqual({ name: "other__call_wink_tool", input });
    // Gemini may prefix an MCP tool with its server; the row keeps the prefix a direct call shows
    expect(originalCatalogCall("openmausbot-agents/call_wink_tool", input, "agents")).toEqual({ name: "openmausbot-agents/generate_image", input: input.arguments });
    expect(originalCatalogCall("call_wink_tool", { name: "react", arguments: {} }, "agents")).toEqual({ name: "call_wink_tool", input: { name: "react", arguments: {} } });
  });
});

describe("rules off", () => {
  const index = readFileSync(new URL("../index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const declared = (name: string) => {
    const at = index.indexOf(`\nconst ${name} =`);
    return at < 0 ? "" : index.slice(at, index.indexOf(";\n", at));
  };
  // each ruleText call in index.ts: its rule name and the source of what it drops
  const calls = (() => {
    const found: { name: string; dropped: string }[] = [];
    for (let at = index.indexOf("ruleText("); at >= 0; at = index.indexOf("ruleText(", at + 1)) {
      let depth = 0, quote = "", i = at + "ruleText".length;
      for (; i < index.length; i++) {
        const c = index[i];
        if (quote) { if (c === "\\") i++; else if (c === quote) quote = ""; continue; }
        if (c === '"' || c === "'" || c === "`") quote = c;
        else if (c === "(") depth++;
        else if (c === ")" && --depth === 0) break;
      }
      const args = index.slice(at + "ruleText(".length, i);
      const body = args.replace(/^\s*"\w+",\s*/, "");
      const names: string[] = body.match(/\b[A-Z][A-Z_]{3,}\b/g) ?? [];
      found.push({ name: /^\s*"(\w+)"/.exec(args)?.[1] ?? "", dropped: [body, ...names.map(declared), names.includes("CODE_FIX_INSTRUCTIONS") ? CODE_FIX_INSTRUCTIONS : ""].join("\n") });
    }
    return found;
  })();

  it("is off by default and leaves every block as it is", () => {
    vi.stubEnv("ORBIT_WINK_RULES_OFF", "");
    for (const name of RULES_OFF_NAMES) expect(ruleText(name, " block.")).toBe(" block.");
  });

  it("drops only the blocks it names", () => {
    vi.stubEnv("ORBIT_WINK_RULES_OFF", "showImage, replyVoice");
    for (const name of RULES_OFF_NAMES) expect(ruleText(name, " block.")).toBe(["showImage", "replyVoice"].includes(name) ? "" : " block.");
  });

  it("never offers notes, memory, asks, lessons or the owner's rules", () => {
    expect(RULES_OFF_NAMES.filter((name) => new Set<string>(NEVER_OFF).has(name))).toEqual([]);
    vi.stubEnv("ORBIT_WINK_RULES_OFF", NEVER_OFF.join(","));
    for (const name of RULES_OFF_NAMES) expect(ruleOff(name)).toBe(false);
    for (const kept of [declared("ALWAYS_REPLY_FUNCTIONAL_INSTRUCTIONS"), declared("REPEAT_MISTAKES_INSTRUCTIONS"), TASK_ASKS_PROMPT]) expect(kept).toMatch(MEMORY_WORDS);
    expect(calls.map((call) => call.name).sort()).toEqual(["alwaysReply", "alwaysReply", "codeFix", "forum", "plainWords", "replyVoice", "search", "showImage"]);
    for (const { name, dropped } of calls) {
      expect(RULES_OFF_NAMES).toContain(name);
      expect(dropped, name).not.toMatch(MEMORY_WORDS);
      expect(dropped, name).not.toMatch(/memorySystemPrompt|aboutYouPrompt|picksPrompt|keepGoing|REPEAT_MISTAKES|TASK_ASKS|LESSON_RULE/);
    }
  });
});
