import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import { VERIFY_ROUTES } from "../shared/live-verify.ts";
import { WEB_READ_ROUTE } from "../shared/web-read.ts";
import { spawnTestNode } from "./testing/harness-auth.ts";
import { BOARD_ROUTES } from "./board-routes.ts";
import { autoVerdict } from "./auto-approve.ts";
import { currentScope, checkToolList, mayUseTool } from "./tool-access.ts";
import { CommsCallers } from "./comms-caller.ts";

const roles = ["owner", "shared", "member", "readOnly", "guest", "webhook"] as const;
const answering = [
  "board_search", "check_delegation", "list_bots", "list_routines", "no_reply_needed", "react", "save_lesson",
  "search_my_chats", "usage_status", "wait_delegation", "web_read",
];
const working = [
  ...answering, "ask_bot", "ask_user", "board_post", "call_api", "create_bot", "create_channel", "delegate_bot",
  "generate_image", "link_room_fix", "pc_load", "pin_goal", "post_to_group", "post_to_owner", "propose_routine",
  "propose_routine_action", "report_issue", "request_credential", "set_keep_going", "show_image", "terminal_close",
  "terminal_playbook", "terminal_read", "terminal_send", "terminal_spawn", "update_task_state", "verify_site", "wake_me",
].sort();
const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const paths = [...new Set([
  ...[...index.matchAll(/path === "(\/api\/internal\/[\w/-]+)"/g)].map((match) => match[1]!),
  BOARD_ROUTES.search, BOARD_ROUTES.post, WEB_READ_ROUTE, VERIFY_ROUTES.tool, "/api/internal/delegations/task",
])].sort();

const catalog = new Map<string, Set<string>>();
it.each(roles)("records the tools offered to %s with optional features enabled", async role => {
  const readOnly = role === "readOnly" || role === "guest";
  const env = {
    ...process.env, OMB_TOOL_ROLE: role, OMB_BOT_ID: "bot", OMB_THREAD_ID: "room", OMB_COMMS_TOKEN: "fixture",
    OMB_TERMINAL_URL: "http://127.0.0.1:1", OMB_TERMINAL_TOKEN: "fixture", OMB_READ_ONLY_TURN: readOnly ? "1" : "0",
    OMB_WINK_TOOL_CATALOG: "0", OMB_OWNER_CHATS: "1", OMB_GROUP_LESSONS: "1", OMB_TEAM_REPORTS: "1", OMB_LIVE_VERIFY: "1",
  };
  const names = new Set<string>();
  for (const driver of readOnly ? ["agents"] : ["agents", "terminal"]) {
    const file = fileURLToPath(new URL(`./drivers/${driver}-proxy.ts`, import.meta.url));
    const child = spawnTestNode(process.execPath, [file], { env: { ...env }, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
    let list = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { list += chunk; });
    child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
    expect((await once(child, "close"))[0]).toBe(0);
    for (const tool of JSON.parse(list).result.tools) names.add(tool.name);
  }
  expect(names.has("react")).toBe(true);
  if (readOnly) expect(names.has("create_bot")).toBe(false);
  if (role === "webhook") {
    expect([...names].sort()).toEqual(working.filter(name => !["create_bot", "search_my_chats"].includes(name)));
  } else if (role === "guest") {
    expect([...names].sort()).toEqual(answering.filter(name => !["usage_status", "list_routines"].includes(name)));
  } else expect([...names].sort()).toEqual(readOnly ? answering : working);
  catalog.set(role, names);
});

it.each([
  ["guest", false, working.filter(name => ![
    "usage_status", "list_routines", "propose_routine", "propose_routine_action",
    "create_bot", "create_channel", "request_credential", "ask_bot", "delegate_bot", "post_to_group",
  ].includes(name))],
  ["webhookGuest", false, working.filter(name => !name.startsWith("terminal_") && ![
    "usage_status", "list_routines", "propose_routine", "propose_routine_action",
    "call_api", "generate_image", "create_bot", "create_channel", "request_credential", "search_my_chats",
    "ask_bot", "delegate_bot", "post_to_group",
  ].includes(name))],
] as const)("records the working tool list for %s (readOnly=%s)", async (role, readOnly, expected) => {
  const env = {
    ...process.env, OMB_TOOL_ROLE: role, OMB_BOT_ID: "bot", OMB_THREAD_ID: "room", OMB_COMMS_TOKEN: "fixture",
    OMB_TERMINAL_URL: "http://127.0.0.1:1", OMB_TERMINAL_TOKEN: "fixture", OMB_READ_ONLY_TURN: readOnly ? "1" : "0",
    OMB_WINK_TOOL_CATALOG: "0", OMB_OWNER_CHATS: "1", OMB_GROUP_LESSONS: "1", OMB_TEAM_REPORTS: "1", OMB_LIVE_VERIFY: "1",
  };
  const names = new Set<string>();
  for (const driver of ["agents", "terminal"]) {
    const file = fileURLToPath(new URL(`./drivers/${driver}-proxy.ts`, import.meta.url));
    const child = spawnTestNode(process.execPath, [file], { env: { ...env }, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
    let list = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { list += chunk; });
    child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
    expect((await once(child, "close"))[0]).toBe(0);
    for (const tool of JSON.parse(list).result.tools) names.add(tool.name);
  }
  expect([...names].sort()).toEqual(expected);
});

afterAll(() => {
  if (!process.env.TOOL_TABLE_FILE) return;
  const tools = [...new Set([...catalog.values()].flatMap(names => [...names]))].sort();
  const rows = tools.map(name => [name, ...roles.map(role => Number(catalog.get(role)?.has(name)))]);
  writeFileSync(process.env.TOOL_TABLE_FILE + ".tools", JSON.stringify([["tool", ...roles], ...rows]));
});

const roleOf = (source: Parameters<typeof currentScope>[0]) =>
  currentScope(source, (room, botId) => room === "room" && botId === "bot").role;

it("downgrades a share without its room or after the owner switches it off", () => {
  const bot = { botId: "bot", threadId: "room" };
  expect(roleOf({ ...bot, scope: { role: "shared" } })).toBe("member");
  expect(roleOf({ ...bot, scope: { role: "shared", room: "other" } })).toBe("member");
  expect(roleOf({ ...bot, scope: { role: "shared", room: "room" } })).toBe("shared");
});

it("walks every internal route with each caller before the handler's own checks", () => {
  const callers = new CommsCallers();
  const headers = roles.map(role => "Bearer " + callers.token("bot", "room", { role, room: "room" }));
  const rows = paths.map(path => [path.slice("/api/internal/".length), ...headers.map(header => Number(callers.allows(header, path, () => false, roleOf)))]);
  if (process.env.TOOL_TABLE_FILE) writeFileSync(process.env.TOOL_TABLE_FILE, JSON.stringify([["route", ...roles], ...rows]));
  expect(rows.length).toBeGreaterThan(38);
  for (const [route, ...allowed] of rows) {
    const desktop = ["terminal-bridge", "google-account", "worker-launch"].includes(String(route));
    expect(allowed.slice(0, 4), String(route)).toEqual(roles.slice(0, 4).map(() => Number(!desktop)));
    if (desktop) expect(allowed).toEqual(roles.map(() => 0));
  }
});

it.each([
  ["guest", "agents", true],
  ["owner", "agents", true],
  ["member", "ask-bot", true],
  ["member", "delegate-bot", true],
  ["shared", "delegate-bot", true],
  ["member", "create-bot", true],
  ["owner", "create-bot", true],
  ["webhook", "create-channel", true],
  ["webhook", "create-bot", false],
  ["owner", "create-channel", true],
  ["readOnly", "routines", true],
  ["shared", "routines", true],
  ["readOnly", "usage", true],
  ["guest", "usage", false],
  ["guest", "routines", false],
  ["guest", "routine-requests", false],
  ["guest", "create-bot", false],
  ["guest", "create-channel", false],
  ["guest", "request-credential", false],
  ["guest", "ask-bot", false],
  ["guest", "delegate-bot", false],
  ["guest", "post-to-group", false],
  ["webhookGuest", "usage", false],
  ["webhookGuest", "routines", false],
  ["webhookGuest", "ask-bot", false],
  ["webhookGuest", "delegate-bot", false],
  ["webhookGuest", "post-to-group", false],
  ["webhookGuest", "create-bot", false],
  ["webhookGuest", "create-channel", false],
  ["webhookGuest", "request-credential", false],
  ["webhookGuest", "call-api", false],
  ["webhookGuest", "generate-image", false],
  ["webhookGuest", "connectors/mcp", false],
  ["webhookGuest", "connectors/request", false],
  ["webhookGuest", "helper-jobs", false],
  ["webhookGuest", "spawn-usage", false],
  ["owner", "routine-requests", true],
  ["shared", "usage", true],
  ["webhook", "my-chats", false],
  ["shared", "my-chats", true],
  ["webhook", "room-fix", true],
  ["owner", "room-fix", true],
  ["webhook", "call-api", true],
  ["webhook", "generate-image", true],
  ["member", "call-api", true],
  ["shared", "call-api", true],
  ["webhook", "connectors/mcp", true],
  ["webhook", "connectors/request", true],
  ["webhook", "request-credential", true],
  ["member", "connectors/mcp", true],
  ["shared", "connectors/mcp", true],
  ["webhook", "helper-jobs", true],
  ["webhook", "spawn-usage", true],
  ["webhook", "worker-playbook", true],
  ["webhook", "launch-note", true],
  ["webhook", "post-to-group", true],
  ["webhook", "web-read", true],
  ["webhook", "board-search", true],
  ["shared", "helper-jobs", true],
] as const)("%s access to %s", (role, route, allowed) => {
  const callers = new CommsCallers();
  const token = callers.token("bot", "room", { role, room: "room" });
  expect(callers.allows("Bearer " + token, "/api/internal/" + route, () => false, roleOf)).toBe(allowed);
});

it.each([
  ["call_api", true],
  ["mcp__agents__generate_image", true],
  ["react", true],
  ["mcp__composio__lookup", true],
  ["mcp__terminal__terminal_spawn", true],
  ["mcp__terminal__terminal_send", true],
  ["mcp__agents__create_bot", false],
  ["mcp__agents__search_my_chats", false],
] as const)("checks unattended access to %s separately from owner Auto", (name, allowed) => {
  expect(autoVerdict({ autoApprove: true }, name, "test").source).toBe("auto-mode");
  const outside = autoVerdict({ autoApprove: true }, name, "test", { webhook: true, unattended: true });
  expect(outside.source === "unattended-deny").toBe(!allowed);
});

it("uses the same permissions before and after an outside job enters a group", () => {
  for (const name of [...working, "composio", "request_connector"]) {
    expect(mayUseTool("webhookTask", name), name).toBe(mayUseTool("webhook", name));
  }
});

it("names the permission table when a tool has no entry", () => {
  expect(() => checkToolList([{ name: "new_tool" }])).toThrow("Add new_tool to the tool permissions in server/tool-access.ts");
});
