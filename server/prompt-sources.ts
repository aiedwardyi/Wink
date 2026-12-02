import { PICK_KEYS_BUDGET_BYTES, PICKS_BUDGET_BYTES } from "./picks.ts";

// Every stored source that rides a bot's turn: its byte budget, where the rest goes past it, and who closes or retires its rows.
// server/prompt-sources.test.ts fails on a prompt part missing from PROMPT_PARTS, and renders each source at 1x and 50x its data against its budget.
// Overflow never deletes: what does not fit stays on file, where an exact lookup or a later turn finds it.
export type PromptSource = {
  /** bytes per turn, or a share of the model's context window */
  budget: number | { window: number };
  overflow: string;
  cleaner: string;
  /** the test that holds the cap, for a source the growth test cannot render alone */
  proof?: string;
};

export const PROMPT_SOURCES = {
  picks: {
    budget: PICKS_BUDGET_BYTES + PICK_KEYS_BUDGET_BYTES,
    overflow: "Current picks past it stay in memory/decisions.md; the block lists their keys for an exact lookup, the oldest past the key budget as a count.",
    cleaner: "A newer answer on the same card or question replaces the pick (applyPicks).",
  },
  goals: {
    budget: 2_000,
    overflow: "A cut goal ends in \"...\"; its whole text stays in memory/decisions.md.",
    cleaner: "pin_goal done, by the bot or the user.",
  },
  memory: {
    budget: 26_000,
    overflow: "MEMORY.md past the cut stays whole on file, and memory lookup reads it.",
    cleaner: "The bot keeps it curated by the memory rule; Auto Notes spills to memory/auto-notes-overflow.md.",
  },
  "about-you": {
    budget: 49_000,
    overflow: "Lines past the cut stay in the shared file, and memory lookup reads them.",
    cleaner: "The user removes a source in Settings.",
  },
  "bot-import": {
    budget: 49_000,
    overflow: "Lines past the cut stay in the bot's import file, and memory lookup reads them.",
    cleaner: "The user removes the import.",
  },
  asks: {
    budget: 134_000,
    overflow: "Past MAX_STATUS_ASKS_BYTES the least recently shown wait for the next turn; every ask stays in the task record.",
    cleaner: "The bot closes each by ID, a merged PR closes its ask (ask-prs), and trimClosed drops closed rows.",
  },
  "task-record": {
    budget: 16_384,
    overflow: "The writer prunes older details on save; shown fields end in [more saved].",
    cleaner: "update_task_state overwrites it at each milestone.",
  },
  "saved-paths": {
    budget: 5_000,
    overflow: "Past MAX_MEMORY_RECORDED_BYTES the rest ride as a count; the record keeps every path.",
    cleaner: "update_task_state replaces the recorded paths.",
  },
  "parked-copies": {
    budget: 6_000,
    overflow: "None needed: one name per copy sync could not merge.",
    cleaner: "Memory sync clears a copy once the file holds it; the bot merges the rest.",
  },
  playbooks: {
    budget: 25_000,
    overflow: "Past three playbooks or MAX_RENDERED_CHARS the rest stay installed and mount on a turn that names them.",
    cleaner: "The user uninstalls a playbook.",
  },
  skills: {
    budget: 4_600,
    overflow: "Past 15 skills or 4,000 bytes the rest stay listed in skills/skills.json.",
    cleaner: "The user disables or removes a skill.",
  },
  roster: {
    budget: 18_500,
    overflow: "Past ROSTER_MAX_BOTS a count line; list_bots has the rest.",
    cleaner: "The user removes or hides bots.",
  },
  "saved-keys": {
    budget: 8_000,
    overflow: "None needed: one host name per saved key.",
    cleaner: "The user removes a key in Settings.",
  },
  profile: {
    budget: 13_000,
    overflow: "None: the user writes it and sees all of it in Settings.",
    cleaner: "The user edits it.",
    proof: "server/bot-profile.test.ts",
  },
  "turn-notes": {
    budget: { window: 0.325 },
    overflow: "A note that does not fit waits for the next turn.",
    cleaner: "Each note rides once; its delivered marker moves past it.",
    proof: "server/mail.test.ts",
  },
  recall: {
    budget: 1_600,
    overflow: "Only the best rows ride, MAX_ROWS within MAX_CHARS; the files stay whole.",
    cleaner: "Each turn looks up afresh; a row shown once in a session is not shown again.",
    proof: "server/memory-lookup.test.ts",
  },
  "chat-history": {
    budget: { window: 0.5 },
    overflow: "Older turns fold into the chat summary; the chat stays whole on disk.",
    cleaner: "Each summary build replaces the last.",
    proof: "server/context-compaction.test.ts",
  },
} as const satisfies Record<string, PromptSource>;

export type PromptSourceName = keyof typeof PROMPT_SOURCES;

/** Each part the turn builders in index.ts join into a prompt, and the stored sources it carries; fixed rule text carries none. */
export const PROMPT_PARTS: Readonly<Record<string, readonly PromptSourceName[]>> = {
  ALWAYS_REPLY_INSTRUCTIONS: [],
  CREDENTIAL_PROMPT: [],
  DEFAULT_RULES: [],
  DETAILED_REPLY_INSTRUCTIONS: [],
  LANE_HANDOFF_LINE: [],
  SHOW_IMAGE_GUIDANCE: [],
  TASK_ASKS_PROMPT: [],
  aboutYouPrompt: ["about-you", "bot-import"],
  accessRules: [],
  accountNotes: ["turn-notes"],
  askNotes: ["turn-notes"],
  asksNudge: ["asks"],
  base: [],
  "bot.description": ["profile"],
  "bot.name": ["profile"],
  "bot.title": ["profile"],
  callLines: ["turn-notes"],
  closedAsk: ["turn-notes"],
  "closes.notes": ["turn-notes"],
  coordinationPrompt: ["roster"],
  credentialPrompt: ["saved-keys"],
  "group.bulletin": ["profile"],
  "group.name": ["profile"],
  harnessPlaybookPrompt: [],
  installedPlaybookInstructions: ["playbooks"],
  "keepGoing.rules": [],
  late: ["turn-notes"],
  mailParts: ["turn-notes"],
  memoryNotice: ["turn-notes"],
  memorySystemPrompt: ["memory", "picks", "goals", "parked-copies"],
  memoryText: ["saved-paths"],
  notesNotice: ["turn-notes"],
  packagePlaybooks: ["playbooks"],
  paneNotes: ["turn-notes"],
  persona: ["profile"],
  projectFolderPrompt: [],
  projectNotesPrompt: [],
  quickAnswers: ["turn-notes"],
  quickAnswersSinceLastUserTurn: ["turn-notes"],
  reactPrompt: [],
  reactionSystemGuidance: [],
  reactionToolGuidance: [],
  recallNotes: ["recall"],
  recordText: ["task-record", "asks"],
  renderSkillInstructions: ["skills"],
  roomEchoes: ["turn-notes"],
  roomEchoesSinceLastUserTurn: ["turn-notes"],
  roster: ["profile"],
  routineCards: ["turn-notes"],
  routineCardsSinceLastUserTurn: ["turn-notes"],
  routinePrompt: [],
  savedKeysPrompt: ["saved-keys"],
  showImagePrompt: [],
  skillInstructions: ["skills"],
  stoppedNotes: ["turn-notes"],
  syncNotes: ["turn-notes"],
  system: [],
  tagged: [],
  taskStatePrompt: [],
  "teamReports.prompt": [],
  teammatesLine: ["profile"],
  turnPrompt: [],
  turnTranscript: ["chat-history"],
  unlandedNotice: ["turn-notes"],
  userName: [],
};
