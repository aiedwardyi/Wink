import { join } from "node:path";
import { text } from "node:stream/consumers";

import { VERIFY_TOOL_ENV } from "../../shared/live-verify.ts";
import { TOOLS as terminal } from "../drivers/terminal-proxy.ts";
import { CATALOG_TOOLS } from "../drivers/tool-catalog.ts";
import { AGENTS_IDENTITY } from "./agents-tools.ts";
import { spawnTestNode } from "./harness-auth.ts";

const listed = async (proxy: string) => {
  const child = spawnTestNode(process.execPath, [join(import.meta.dirname, "..", proxy)], {
    stdio: ["pipe", "pipe", "inherit"],
    env: {
      ...process.env, ...AGENTS_IDENTITY, OMB_READ_ONLY_TURN: "0", OMB_WINK_TOOL_CATALOG: "0",
      OMB_TEAM_REPORTS: "1", OMB_IMPORT_MEMORY: "1", OMB_OWNER_CHATS: "1", OMB_GROUP_LESSONS: "1", [VERIFY_TOOL_ENV]: "1",
    },
  });
  child.stdin.end('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n');
  const tools = JSON.parse(await text(child.stdout)).result.tools as { name: string }[];
  if (!tools.length) throw new Error(`No tools from ${proxy}`);
  return tools;
};
const lists = await Promise.all(["drivers/agents-proxy.ts", "drivers/phone-proxy.ts", "drivers/dweb-proxy.ts", "computer-proxy.ts"].map(listed));
const tools = [...terminal, ...CATALOG_TOOLS, ...lists.flat()];
export const winkToolNames = [...new Set(tools.map(tool => tool.name))];
const names = new RegExp(`(?:\\b|__)(?:${tools.map(tool => tool.name.replace(/[^\w-]/g, "\\$&")).join("|")})\\b`, "g");

export function winkToolsIn(text: string) {
  // "Users can react" and "status question" are ordinary English.
  return text.replace(/\b(?:Users can react to messages|status (?:line|board|question)|or status from)\b/g, "").match(names) ?? [];
}
