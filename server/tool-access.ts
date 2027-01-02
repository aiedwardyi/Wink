export type ToolRole = "owner" | "shared" | "member" | "readOnly" | "guest" | "webhook" | "webhookTask" | "webhookGuest";

const all: ToolRole[] = ["owner", "shared", "member", "readOnly", "guest", "webhook", "webhookTask", "webhookGuest"];

export const teamAndJobs: ToolRole[] = all.filter(role => role !== "guest" && role !== "webhookGuest");
const inside: ToolRole[] = ["owner", "shared", "member", "readOnly", "guest"];
const insideAndJobs: ToolRole[] = all.filter(role => role !== "webhookGuest");
const teamInside: ToolRole[] = inside.filter(role => role !== "guest");

// The last column keeps the existing read-only tool list separate from route admission.
const tools: Record<string, readonly [string, ToolRole[], boolean?]> = {
  list_bots: ["agents", all, true],
  ask_bot: ["ask-bot", teamAndJobs],
  delegate_bot: ["delegate-bot", teamAndJobs],
  check_delegation: ["delegations", all, true],
  wait_delegation: ["delegations", all, true],
  create_bot: ["create-bot", teamInside],
  update_task_state: ["task-state", all],
  create_channel: ["create-channel", teamAndJobs],
  ask_user: ["ask-user", all],
  react: ["react", all, true],
  no_reply_needed: ["", all, true],
  board_search: ["board-search", all, true],
  board_post: ["board-post", all],
  web_read: ["web-read", all, true],
  verify_site: ["verify-site", all],
  show_image: ["show-image", all],
  generate_image: ["generate-image", insideAndJobs],
  call_api: ["call-api", insideAndJobs],
  composio: ["connectors/mcp", insideAndJobs],
  request_connector: ["connectors/request", insideAndJobs],
  request_credential: ["request-credential", teamAndJobs],
  usage_status: ["usage", teamAndJobs, true],
  pc_load: ["pc-load", all],
  list_routines: ["routines", teamAndJobs, true],
  propose_routine: ["routine-requests", teamAndJobs],
  propose_routine_action: ["routine-requests", teamAndJobs],
  wake_me: ["wake", all],
  set_keep_going: ["keep-going", all],
  pin_goal: ["goal", all],
  report_issue: ["team-report", all],
  import_memory: ["import-memory", all],
  search_my_chats: ["my-chats", inside, true],
  save_lesson: ["group-lesson", all, true],
  link_room_fix: ["room-fix", all],
  post_to_group: ["post-to-group", teamAndJobs],
  post_to_owner: ["post-to-owner", all],
  computer: ["computer-control", all],
  terminal_spawn: ["spawn-usage", insideAndJobs],
  terminal_playbook: ["worker-playbook", insideAndJobs],
  terminal_send: ["launch-note", insideAndJobs],
  terminal_read: ["helper-jobs", insideAndJobs],
  terminal_close: ["", insideAndJobs],
  status: ["", all],
  read_screen: ["", all],
  screenshot: ["", all],
  list_apps: ["", all],
  open_app: ["", all],
  tap_text: ["", all],
  tap: ["", all],
  swipe: ["", all],
  type_text: ["", all],
  press: ["", all],
  find_wink_tool: ["", all],
  call_wink_tool: ["", all],
  approve: ["", all],
  dweb_status: ["", all],
  dweb_repo_status: ["", all],
  dweb_opencode_models: ["", all],
  dweb_opencode_run: ["", all],
  browser_state: ["", all],
  browser_snapshot: ["", all],
  browser_click: ["", all],
  browser_fill: ["", all],
  wait_for_navigation: ["", all],
  observation_metrics: ["", all],
  computer_status: ["", all],
  computer_request_help: ["", all],
  click: ["", all],
  press_key: ["", all],
  scroll: ["", all],
  computer_batch: ["", all],
  computer_exec: ["", all],
  open_url: ["", all],
};

const routes = new Map<string, ToolRole[]>();
for (const [path, roles] of Object.values(tools)) {
  if (!path) continue;
  const other = routes.get(path);
  if (other && all.some(role => other.includes(role) !== roles.includes(role))) {
    throw new Error(`Give tools sharing ${path} the same permissions in server/tool-access.ts`);
  }
  routes.set(path, roles);
}
export function currentScope(source: ToolCaller, shared: (room: string, botId: string) => boolean): ToolScope {
  const { botId, scope } = source;
  if (scope?.role === "shared" && (!scope.room || !shared(scope.room, botId))) return { role: "member", ...(scope.privateHelper && { privateHelper: true }) };
  return scope ?? { role: "owner" };
}

export function internalAccess(path: string, role: ToolRole): boolean {
  if (path === "delegations") return false;
  const route = /^delegations\/[^/]+$/.test(path) ? "delegations" : path;
  return routes.get(route)?.includes(role) === true;
}

export function mayUseTool(role: ToolRole, name: string): boolean {
  if (!Object.hasOwn(tools, name)) return false;
  return tools[name]![1].includes(role);
}

export function listedTool(role: ToolRole, name: string, readOnly: boolean): boolean {
  return mayUseTool(role, name) && (!readOnly || tools[name]![2] === true);
}

export function toolRole(value: string | undefined, readOnly = false): ToolRole {
  return all.find(role => role === value) ?? (readOnly || value !== undefined ? "readOnly" : "owner");
}

export function checkToolList(list: readonly { name: string }[]) {
  for (const { name } of list) {
    if (!Object.hasOwn(tools, name)) throw new Error(`Add ${name} to the tool permissions in server/tool-access.ts`);
  }
}

export function toolList<T extends { name: string }>(tools: readonly T[], role = toolRole(process.env.OMB_TOOL_ROLE)) {
  checkToolList(tools);
  return tools.filter(tool => mayUseTool(role, tool.name));
}

export interface ToolScope {
  role: ToolRole;
  room?: string;
  privateHelper?: true;
  /** The turn answers a guest's own line; what it sets for later stays a guest's. */
  answersGuest?: true;
}

export interface ToolCaller {
  scope?: ToolScope;
  botId: string;
  threadId: string;
}

export function senderMatches(source: ToolCaller, fields: { fromBotId?: unknown; fromThreadId?: unknown; botId?: unknown; threadId?: unknown; self?: unknown }) {
  return [fields.fromBotId, fields.botId, fields.self].every(id => id === undefined || id === source.botId)
    && [fields.fromThreadId, fields.threadId].every(id => id === undefined || id === source.threadId);
}
