// A bot's current step as a fixed word, never the tool's own name, input or output: a teammate's PC can't see the host's files.
export const TOOL_STEPS = ["runningCommand", "readingFile", "writingFile", "editingFile", "searchingWeb", "readingPage", "searching", "lookingAtScreen", "usingComputer", "openingPage", "checkingWho", "askingTeammate"] as const;
export type ToolStep = (typeof TOOL_STEPS)[number];

const STEPS: Array<[RegExp, ToolStep]> = [
  [/\b(?:bash|shell|terminal|exec|command|run_command)\b/i, "runningCommand"],
  [/\b(?:read|read_file|view|open_file)\b/i, "readingFile"],
  [/\b(?:write|write_file|create_file)\b/i, "writingFile"],
  [/\b(?:edit|apply_patch|replace|str_replace)\b/i, "editingFile"],
  [/\b(?:web_search|search_web)\b/i, "searchingWeb"],
  [/\b(?:web_fetch|fetch_url|read_page)\b/i, "readingPage"],
  [/\b(?:grep|glob|find|search)\b/i, "searching"],
  [/\b(?:screenshot|screen_capture)\b/i, "lookingAtScreen"],
  [/\b(?:click|type|keypress|press|scroll|computer)\b/i, "usingComputer"],
  [/\b(?:open_url|navigate)\b/i, "openingPage"],
  [/\b(?:list_bots|list_agents)\b/i, "checkingWho"],
  [/\b(?:ask_bot|delegate_bot|send_message)\b/i, "askingTeammate"],
];

/** The step a tool chip names, or undefined for a tool with no plain word. */
export function toolStep(toolName: string): ToolStep | undefined {
  const name = toolName.replace(/^mcp__[^_]+__/, "").split(":", 1)[0] ?? "";
  return STEPS.find(([pattern]) => pattern.test(name))?.[1];
}

type StepRow = { roomReplyId?: string; kind?: string; from?: { botId: string }; tool?: { name: string; ok?: boolean }; comm?: unknown };

/** The step a group's bot is on: the running tool at the end of its own slot. */
export function slotStep(rows: readonly StepRow[], slot: string, botId: string): ToolStep | undefined {
  const tail = rows.findLast((row) => (row.roomReplyId ? `room-reply-${row.roomReplyId}` === slot : !slot.startsWith("room-reply-")));
  return tail?.kind === "activity" && tail.from?.botId === botId && tail.tool && tail.tool.ok === undefined && !tail.comm ? toolStep(tail.tool.name) : undefined;
}
