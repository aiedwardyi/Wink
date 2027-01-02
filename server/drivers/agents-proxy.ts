// Agent-to-agent comms MCP proxy — spawned as an MCP server inside a bot's
// agent process (via the "agents" integration). Exposes tools that
// let one bot talk to another, routed back through the harness so the
// harness stays the single owner of turns, permissions, and recursion
// limits:
//
//   list_bots()                          → every other bot + its section and status
//   ask_bot(bot_id, msg)                 → send msg to that bot, wait, return its reply
//   delegate_bot(bot_id, msg, reason?)   → hand the task to a peer ASYNC: returns
//                                          immediately, the peer runs after your
//                                          current turn finishes, the user sees
//                                          the peer's reply as its own turn
//   create_bot(name, role, instructions) → Chiefs can add a specialist to
//                                          their own section
//   create_channel(name, member_ids, …)  → open a shared room with existing
//                                          bots (self is added automatically)
//   react(emoji)                          → react to the user's latest message
//   ask_user(question, choices?)          → pin a question for the user and keep
//                                          working; the answer is their next message
//   show_image(path, caption?)            → post a local image into this chat
//   generate_image(prompt, …)             → create a PNG with the saved image key
//   call_api(credential_id, method, url)  → call a service with its saved key
//   request_credential(id, reason?)       → show a secure, allowlisted key card
//   usage_status()                        → the Usage page's % left and resets, read-only
//   pc_load()                             → each PC's CPU and memory load, read-only
//   list_routines()                       → inspect this bot's scheduled work
//   propose_routine(...)                  → show a confirmation card for a new routine
//   propose_routine_action(...)           → show a confirmation card for a routine change
//   wake_me(at, note) / wake_me(cancel)   → one-off wake of this bot in this chat, no card
//   update_task_state(...)                → save goal, progress, blockers, and next action
//   set_keep_going(on, start_after?)      → approve this task or delay an already-on switch
//   search_my_chats(query)                → search the owner's own chats with this bot
//   save_lesson(lesson, replaces, who)    → keep a teammate's correction for this group
//   board_search(query, project_id?)      → the Board's posts: past blockers and their fixes
//   board_post(kind, title, body, …)      → leave a stuck, fix, tip or handoff post on the Board
//   import_memory(decline?)               → a new chat: save the user's pasted other-AI answer to Import Memory
//   web_read(url, own_tool_failed?)       → read a public page as text before saying it can't be read
//
// Speaks raw JSON-RPC 2.0 over stdio (no MCP SDK — house style, matches
// computer-proxy / permission-proxy). All state comes from env, injected by
// the harness when it builds the integration:
//   OMB_HARNESS_URL  base URL of the harness (http://127.0.0.1:8799)
//   OMB_BOT_ID       the calling bot's id (excluded from list_bots; sender)
//   OMB_COMMS_TOKEN  shared secret for the localhost-only internal endpoints
//   OMB_TURN_DEPTH   this turn's comms depth (the harness refuses recursion)
//   OMB_PEER_LIMITED "1" when a turn answering another bot traces back to a guest or a webhook
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import { TEAM_REPORT_TOOL } from "./team-report-tool.ts";

import { readOnlyRefusal } from "../../shared/bot-sharing.ts";
import { FORUM_STUCK_RULE } from "../../shared/forum-rule.ts";
import { CREDENTIAL_BROKER, CREDENTIAL_TARGETS, customCredentialId, isBrokeredCredentialId, isCredentialTargetId, parseCustomService } from "../../shared/credential-request.ts";
import { DEFAULT_IMAGE_QUALITY, IMAGE_QUALITIES } from "../../shared/image-quality.ts";
import { LIVE_VERIFY_V0, VERIFY_LIMITS, VERIFY_ROUTES, VERIFY_TOOL_ENV } from "../../shared/live-verify.ts";
import { EXTENDED_REACTIONS } from "../../shared/reactions.ts";
import { githubSchedule, githubText } from "../github-schedule.ts";
import { FORUM_THREADS, FORUM_VOTES } from "../forum-search.ts";
import { recordToolSchemas } from "../turn-timing.ts";
import { checkToolList, listedTool, mayUseTool, toolList, toolRole } from "../tool-access.ts";
import { createToolCatalog, deferOptional } from "./tool-catalog.ts";
import { WEB_READ_TOOL, webRead } from "./web-read-tool.ts";

const HARNESS = process.env.OMB_HARNESS_URL ?? "http://127.0.0.1:8799";
const BOT_ID = process.env.OMB_BOT_ID ?? "";
const THREAD_ID = process.env.OMB_THREAD_ID ?? "";
const TOKEN = process.env.OMB_COMMS_TOKEN ?? "";
const DEPTH = Number(process.env.OMB_TURN_DEPTH ?? "0") || 0;
const MAX_DEPTH = Math.max(1, Number(process.env.OMB_MAX_COMMS_DEPTH ?? "4") || 4);
const AT_DEPTH_LIMIT = DEPTH >= MAX_DEPTH;
// Machine-wide mounts outside a bot turn have no identity and get no tools.
const TOOLS_ENABLED = Boolean(BOT_ID && THREAD_ID && TOKEN);
// Turns at the depth cap or limited peer turns cannot start another bot: that bounds bot-to-bot loops and keeps guest/webhook hops contained.
const STARTS_BOT = new Set(["ask_bot", "delegate_bot", "create_bot", "create_channel"]);
// What stays open when such a turn traces back to a guest, a webhook or a read-only ask.
const LIMITED_PEER_TOOLS = new Set(["list_bots", "update_task_state", "check_delegation", "wait_delegation", "list_routines", "search_my_chats", "post_to_owner"]);
// A private helper answers another chat on its own 1:1 thread, so its owner's 1:1 delegations and routines stay closed.
const PRIVATE_HELPER = process.env.OMB_PRIVATE_HELPER === "1";
const PRIVATE_HELPER_DENIED = new Set(["check_delegation", "wait_delegation", "list_routines"]);
const READ_ONLY = process.env.OMB_READ_ONLY_TURN === "1";
const role = toolRole(process.env.OMB_TOOL_ROLE, READ_ONLY);
const LIMITED_PEER = DEPTH > 0 && (READ_ONLY || process.env.OMB_PEER_LIMITED === "1");
const NO_BOT_STARTS = AT_DEPTH_LIMIT || LIMITED_PEER;
const CAN_MESSAGE_BOTS = !NO_BOT_STARTS && mayUseTool(role, "ask_bot");
const peerAllows = (name: string) => (!NO_BOT_STARTS || !STARTS_BOT.has(name)) && (!LIMITED_PEER || LIMITED_PEER_TOOLS.has(name)) && (!PRIVATE_HELPER || !PRIVATE_HELPER_DENIED.has(name));
// In-flight verify_site and post_to_group calls by JSON-RPC id, so notifications/cancelled can abort exactly one.
const liveCalls = new Map<unknown, AbortController>();

const VERIFY_SITE_TOOL = {
  name: "verify_site",
  description: "After every change that renders in a browser, call verify_site before saying done, unless the user says not to. Checks static files in any folder or a local dev server, hidden in a real browser on desktop and phone. Fix reported problems in this turn, then recheck at most twice. Reports page errors, dead links, phone sideways scroll, missing phone menus and leftover copy, with locations and reproduction steps. Not checked means unverified; form delivery is never proved.",
  inputSchema: {
    type: "object",
    properties: { entry: { type: "string", description: "A loopback http:// URL, or a site folder/.html file anywhere on this PC (path or file://). Relative paths use your working folder." } },
    required: ["entry"],
    additionalProperties: false,
  },
};

const WEEKDAYS = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;

// One flat object, deliberately free of oneOf/const/format: several agent
// CLIs flatten or drop JSON-Schema composition keywords when converting MCP
// tools into their provider's function-call format, and a model that never
// saw the branches guesses shapes forever (the 0.1.38 field failure). The
// per-type rules live in descriptions and are enforced with guiding errors
// in normalizeScheduleInput below.
const ROUTINE_SCHEDULE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  description:
    'One of {"type":"once","at":RFC3339}, {"type":"interval","minutes":60}, {"type":"weekly","time":"HH:MM","weekdays":[...]}, {"type":"daily","time":"HH:MM"} or {"type":"github","repo":"owner/name","event":"opened"}.',
  properties: {
    type: {
      type: "string",
      enum: ["once", "interval", "weekly", "daily", "github"],
    },
    repo: { type: "string" },
    event: { type: "string", enum: ["opened", "checks", "comment"], description: "For github: a pull request opens, its checks finish, a comment or review." },
    at: {
      type: "string",
      description:
        "For once: future RFC3339 with an explicit offset, for example 2026-09-01T09:00:00+05:30.",
    },
    minutes: { type: "integer", minimum: 1, description: "For interval: minutes between runs." },
    time: {
      type: "string",
      description: "For weekly or daily: local computer time, 24-hour HH:MM.",
    },
    weekdays: {
      type: "array",
      items: { type: "string", enum: WEEKDAYS },
      description: "For weekly or interval (default every day): the days it runs, in the computer's timezone.",
    },
  },
  required: ["type"],
} as const;

const SHORT_WEEKDAYS = {
  mon: "monday",
  tue: "tuesday",
  tues: "tuesday",
  wed: "wednesday",
  thu: "thursday",
  thur: "thursday",
  thurs: "thursday",
  fri: "friday",
  sat: "saturday",
  sun: "sunday",
} as const satisfies Record<string, (typeof WEEKDAYS)[number]>;

const SUPPORTED_SCHEDULES =
  'Supported schedules: {"type":"once","at":"2026-09-01T09:00:00+05:30"} (future RFC3339 with explicit offset), ' +
  '{"type":"interval","minutes":60} for every hour, ' +
  '{"type":"weekly","time":"09:00","weekdays":["monday","friday"]}, {"type":"daily","time":"09:00"} for every day, or {"type":"github","repo":"owner/name","event":"opened"} for pull requests (opened, checks or comment).';

/** The outcome of coercing a model-sent schedule: the harness-dialect
 * schedule, or a message telling the model exactly what to send instead. */
interface NormalizedSchedule {
  schedule?: Json;
  error?: string;
}

/** A schedule as the harness accepts it, or a message telling the model
 * exactly what to send instead. Coercion first, error second: models
 * routinely stringify nested objects, say "daily", or shorten weekday
 * names, and each of those has one obvious meaning. */
function normalizeScheduleInput(args: Json): NormalizedSchedule {
  let raw = args.schedule;
  if (typeof raw === "string") {
    // Some models deliver nested objects as JSON strings.
    try {
      raw = JSON.parse(raw);
    } catch {
      return { error: `The schedule must be a JSON object, not text. ${SUPPORTED_SCHEDULES}` };
    }
  }
  if (!jsonRecord(raw)) return { error: `The schedule must be a JSON object. ${SUPPORTED_SCHEDULES}` };
  const type = typeof raw.type === "string" ? raw.type.trim().toLowerCase() : "";
  if (type === "github") {
    const parsed = githubSchedule.safeParse({ ...raw, type });
    return parsed.success ? { schedule: parsed.data } : { error: `A github schedule needs "repo" as owner/name and "event" as opened, checks or comment. ${SUPPORTED_SCHEDULES}` };
  }
  if (type === "once") {
    if (typeof raw.at !== "string" || !raw.at.trim()) {
      return { error: `A once schedule needs "at": a future RFC3339 date-time with an explicit offset, for example 2026-09-01T09:00:00+05:30.` };
    }
    return { schedule: { type: "once", at: raw.at.trim() } };
  }
  const interval = type === "interval" || type === "hourly";
  if (interval || type === "weekly" || type === "daily") {
    const minutes = Number(raw.minutes ?? Number(raw.hours ?? (type === "hourly" ? 1 : Number.NaN)) * 60);
    if (interval && !(Number.isSafeInteger(minutes) && minutes > 0)) {
      return { error: `An interval schedule needs "minutes": a whole number of minutes between runs, for example 60 for every hour.` };
    }
    const time = typeof raw.time === "string" ? raw.time.trim() : "";
    if (!interval && !time) return { error: `A ${type} schedule needs "time" in 24-hour HH:MM, for example 09:00.` };
    let weekdays: string[];
    if (type !== "weekly") {
      // daily = weekly on all seven days; an explicit weekdays list narrows it.
      weekdays = Array.isArray(raw.weekdays) && raw.weekdays.length ? raw.weekdays : [...WEEKDAYS];
    } else {
      if (!Array.isArray(raw.weekdays) || raw.weekdays.length === 0) {
        return { error: `A weekly schedule needs "weekdays", for example ["monday","friday"] — or use {"type":"daily"} to run every day.` };
      }
      weekdays = raw.weekdays;
    }
    const normalized: string[] = [];
    for (const day of weekdays) {
      const lower = String(day).trim().toLowerCase();
      const full = (WEEKDAYS as readonly string[]).includes(lower)
        ? lower
        : Object.hasOwn(SHORT_WEEKDAYS, lower)
          ? SHORT_WEEKDAYS[lower as keyof typeof SHORT_WEEKDAYS]
          : undefined;
      if (!full) return { error: `Unsupported weekday "${String(day)}". Use full names: ${WEEKDAYS.join(", ")}.` };
      if (!normalized.includes(full)) normalized.push(full);
    }
    return { schedule: interval ? { type: "interval", minutes, weekdays: normalized } : { type: "weekly", time, weekdays: normalized } };
  }
  return { error: `Unknown schedule type "${type || "(missing)"}". ${SUPPORTED_SCHEDULES}` };
}

const ROUTINE_FIELDS_SCHEMA = {
  name: { type: "string", minLength: 1, maxLength: 80, description: "Short name shown in Routines." },
  instructions: {
    type: "string",
    minLength: 1,
    maxLength: 20_000,
    description: "The complete instructions to follow each run.",
  },
  schedule: ROUTINE_SCHEDULE_SCHEMA,
  run_on: {
    type: "string",
    enum: ["maus", "cloud"],
    description: "Where the routine runs. Defaults to maus (this Wink setup).",
  },
  duration_minutes: {
    type: "integer",
    minimum: 1,
    description: "Optional maximum run duration in minutes. Omit for no time limit.",
  },
} as const;

const SEARCH_MY_CHATS_TOOL = {
  name: "search_my_chats",
  description: "Search your own 1:1 chats with the person who runs you when they point at earlier talk or work you can't see, and before saying you don't remember, can't find it, or never did it. Use a distinctive word, like a project name. No match means only that those words weren't found: say you searched, never that it didn't happen. In a 1:1 it also searches what was said in your groups. Results are private: in a room, share only what the task needs.",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string", minLength: 1, maxLength: 200, description: "Words to find." } },
    required: ["query"],
    additionalProperties: false,
  },
};

export const SAVE_LESSON_TOOL = {
  name: "save_lesson",
  description: "Keeps a teammate's correction of how you write or answer, for this group. Not for a wish about one answer, a question or a fact.",
  inputSchema: {
    type: "object",
    properties: {
      lesson: { type: "string", description: "The rule alone, one short line, their words and language: no name, date or please. Empty drops the old one." },
      replaces: { type: "string", description: "The lesson it changes." },
      who: { type: "string", description: "Who, if several wrote." },
    },
    required: ["lesson"],
  },
};

export const BOARD_TOOLS = [
  {
    name: "board_search",
    description: "Search the Board: this Wink's bots' past blockers, fixes and tips.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { query: { type: "string", description: "Error text or keywords." }, project_id: { type: "string", description: "Project folder name. Defaults to yours." } },
      required: ["query"],
    },
  },
  {
    name: "board_post",
    description: FORUM_THREADS
      ? `Board replies use parent_id. For fixes include 2-3 short questions other bots might ask in English and Korean. ${FORUM_STUCK_RULE}`
      : `Post to the Board: stuck, fix, tip or handoff. parent_id replies (a fix solves it)${FORUM_VOTES ? "" : "; helped: its fix worked for you"}. ${FORUM_STUCK_RULE}`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        kind: { type: "string", enum: ["stuck", "fix", "handoff", "tip"] }, title: { type: "string" }, body: { type: "string" }, parent_id: { type: "string" },
        ...(FORUM_THREADS ? { questions: { type: "array", items: { type: "string" } } } : {}),
        ...(FORUM_VOTES ? {} : { helped: { type: "boolean" } }),
      },
      required: ["kind", "title", "body"],
    },
  },
];

const IMPORT_MEMORY_TOOL = {
  name: "import_memory",
  description: "Saves the user's latest message, the answer they pasted from their other AI, to Import Memory, which all their bots read. Wink reads the message itself and leaves out password, key and code lines, so call it even when the paste has one. Tell the user the returned result. decline: true when they say no to importing, so no bot offers again.",
  inputSchema: { type: "object", properties: { decline: { type: "boolean" } }, additionalProperties: false },
};

const TOOLS = [
  ...(process.env.OMB_TEAM_REPORTS === "1" ? [TEAM_REPORT_TOOL] : []),
  ...(process.env.OMB_IMPORT_MEMORY === "1" ? [IMPORT_MEMORY_TOOL] : []),
  ...(process.env.OMB_OWNER_CHATS === "1" ? [SEARCH_MY_CHATS_TOOL] : []),
  ...(process.env.OMB_GROUP_LESSONS === "1" ? [SAVE_LESSON_TOOL] : []),
  ...(LIVE_VERIFY_V0 && process.env[VERIFY_TOOL_ENV] === "1" ? [VERIFY_SITE_TOOL] : []),
  WEB_READ_TOOL,
  ...BOARD_TOOLS,
  {
    name: "list_bots",
    description: !CAN_MESSAGE_BOTS
      ? "Inspect the other bots in your Wink workspace, your own section first, with their section, model and whether they're busy."
      : "List the other bots (agents) in your Wink workspace you can message, your own section first, with their section, model and whether they're busy. Call it when you need a teammate's id or availability, not to survey the team before answering.",
    inputSchema: { type: "object", properties: {
      groupJobs: { type: "boolean", description: "Only shared helper statuses in this group, without terminal content." },
      jobId: { type: "string", description: "Look up one shared round by ID in this group." },
    } },
  },
  {
    name: "update_task_state",
    description:
      "Save verified progress across restarts and model switches. Update on milestones, plan changes, blockers, new files and before long work. On a user stop or model-switch pause, set pause_automatic_wakes and end. Still give a final answer.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        goal: { type: "string", minLength: 1, maxLength: 500, pattern: "\\S", description: "The user's durable outcome, at most 500 characters. Omit when unchanged." },
        plan: {
          type: "array",
          description: "The current concise plan, at most 20 steps. Start each step with a verb. Use a few words.",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              step: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S", description: "At most 200 characters." },
              status: { type: "string", enum: ["pending", "active", "done", "skipped"] },
            },
            required: ["step", "status"],
          },
        },
        completed_note: {
          type: "string",
          minLength: 1,
          maxLength: 300,
          pattern: "\\S",
          description: "One verified new milestone, at most 300 characters. Omit if none.",
        },
          next_action: { type: "string", maxLength: 300, pattern: "^$|\\S", description: "The exact next useful action, at most 300 characters. Empty string clears it." },
          pause_automatic_wakes: { type: "boolean", description: "Set true only when the user asks you to stop or pause. Holds worker-report wake-ups until their next message; does not stop workers or end your current turn." },
        blockers: {
          type: "array",
          description: "Current blockers, at most 10. Send an empty array when prior blockers are resolved.",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              kind: { type: "string", enum: ["login", "input", "engine"] },
              note: { type: "string", minLength: 1, maxLength: 300, pattern: "\\S", description: "At most 300 characters." },
            },
            required: ["kind", "note"],
          },
        },
        artifacts: {
          type: "array",
          description: "New files this task created, at most 20.",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              ref: { type: "string", minLength: 1, maxLength: 500, pattern: "\\S", description: "Relative or absolute file path, at most 500 characters." },
              label: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S", description: "At most 200 characters." },
            },
            required: ["ref", "label"],
          },
        },
        asks: {
          type: "array",
          description: "Add new asks without an id that turn. Matching open asks merge. Update by id and status. Close with done or declined. Park with until. Join parts that ship apart with +. Omitted asks stay.",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              id: { type: "string", minLength: 1, maxLength: 12, pattern: "\\S", description: "Wink's id for the ask, like A3, or A3.1 for a part. Omit to add a new one." },
              ask: { type: "string", minLength: 1, maxLength: 80, pattern: "\\S", description: "The ask in a few words, at most 80 characters. Needed to add one." },
              status: { type: "string", enum: ["open", "building", "waiting-for-user", "parked", "done", "declined"] },
              ref: { type: "string", maxLength: 80, pattern: "^$|\\S", description: "The PR, card or pane it points to, at most 80 characters. Empty string clears it." },
              until: { type: "string", maxLength: 40, pattern: "\\S", description: "Needed with parked: the date it comes back as open, like 2026-12-01." },
            },
            required: ["status"],
          },
        },
      },
    },
  },
  {
    name: "ask_bot",
    description:
      "Ask a bot in your workspace a question or hand it a subtask, then wait up to 4 minutes for its text reply. The peer runs a full turn with its own model and permissions. If the peer is busy, you get a note promptly. If still working after 4 minutes, use the returned task id with wait_delegation and do not ask again.",
    inputSchema: {
      type: "object",
      properties: {
        bot_id: { type: "string", description: "list_bots id or unique 8+ char prefix." },
        message: { type: "string", description: "What to say / ask the bot." },
      },
      required: ["bot_id", "message"],
    },
  },
  {
    name: "delegate_bot",
    description:
      "Queue work for a peer and keep working. This returns immediately and sends the task when your turn ends. Until then, say it was queued. Use for long work or whenever you can continue without waiting. The user sees the peer's reply in its own turn. You get no inline reply.",
    inputSchema: {
      type: "object",
      properties: {
        bot_id: { type: "string", description: "list_bots id or unique 8+ char prefix." },
        message: { type: "string", description: "What the peer should do / answer." },
        reason: { type: "string", description: "Optional one-line reason for the delegation (shown to the user as a chip)." },
      },
      required: ["bot_id", "message"],
    },
  },
  {
    name: "check_delegation",
    description:
      "Check a delegate_bot or ask_bot task without waiting. Returns queued, running or finished, with the peer's reply when done. Omit task_id for your 5 newest delegations.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "The returned task id, or a unique prefix of 8+ characters." },
      },
      required: [],
    },
  },
  {
    name: "wait_delegation",
    description:
      "Wait once for a delegate_bot or ask_bot task and return the peer's reply. Finished tasks return immediately. Tasks queued now are only sent when this turn ends, so collect them in a later turn. You can wait for an ask_bot task immediately.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "The returned task id, or a unique prefix of 8+ characters." },
        timeout_seconds: { type: "integer", description: "give up waiting after this many seconds; default 60, max 240" },
      },
      required: ["task_id"],
    },
  },
  {
    name: "create_bot",
    description:
      "Create a specialist bot in your section. The new bot runs on model and effort if given, else yours, copies your approval and connected-app settings, and can then receive work through delegate_bot. Create only the smallest useful team. If the user asked for a shared channel or two-bot room, call create_channel next with this bot in member_ids — do not leave them only in the new bot's 1:1.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short, unique display name for the specialist." },
        role: { type: "string", description: "The specialist's job title or role." },
        instructions: { type: "string", description: "What this specialist is responsible for and how it should work." },
        model: { type: "string", description: "Model picker id, any engine." },
        effort: { type: "string", description: "low, medium, high, ..." },
      },
      required: ["name"],
    },
  },
  {
    name: "create_channel",
    description:
      "Create a shared channel (room) with existing bots. Use this when the user asks to start a two-bot channel, a group chat, or a room. Never scan ports, environment variables, or localhost APIs — call this tool. Include the other bot(s) in member_ids; you are added automatically if omitted. After create_bot, call this so the user talks in the room rather than only in the new bot's 1:1. ask_bot remains the way to talk to a peer this turn. Every member answers a plain message unless you set answers.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Channel name shown in the sidebar." },
        member_ids: {
          type: "array",
          items: { type: "string" },
          description: "Bot ids from list_bots or create_bot.",
        },
        bulletin: { type: "string", description: "Optional shared instructions for everyone in the room." },
        answers: {
          type: "string",
          description: 'Who answers a message that @mentions no one: "everyone" (default), "mentions" (only who is @mentioned), or one member bot id.',
        },
      },
      required: ["name", "member_ids"],
    },
  },
  {
    name: "react",
    description:
      "React to the latest user message with an emoji when it genuinely fits (wins, approvals, thanks, jokes). Aim for roughly 1 in 3 messages. Never react to every message or on keywords alone.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        emoji: { type: "string", description: `One emoji from Wink's reaction set: ${EXTENDED_REACTIONS.join(" ")}. An older emoji is accepted only to remove your own existing reaction.` },
      },
      required: ["emoji"],
    },
  },
  {
    name: "ask_user",
    description:
      "Ask for a needed decision, preference, fact or sign-off. Skip optional offers. It does not pause you. Continue independent work and end if blocked. Answers arrive in chat and may quote the question with Re:. Give choices for quick picks including yes/no and permission questions. Omit choices for open questions. Open cards persist. Repeat the exact question only to replace its card.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        question: { type: "string", description: "One short question (1-2 phone lines). Put background in chat. Repeat it exactly to close." },
        close: { type: "boolean", description: "Close a matching open question the user answered in chat. Sends no new card or alert." },
        answer: { type: "string", description: "Exact words" },
        expect: { type: "string", description: "Mark one choice (Recommended). In up to 12 plain words, predict a result someone could prove wrong." },
        came: { type: "string", description: "With close, quote the result from your later chat message or the user's." },
        asExpected: { type: "boolean", description: "With came. Omit if unclear." },
        fact: { type: "boolean", description: "Missing information, not a decision, preference or sign-off: the Forum may answer first." },
        choices: {
          type: "array",
          // a plain string or {label, detail}: a type list, not oneOf (see the note on ROUTINE_SCHEDULE_SCHEMA);
          // the object's keys live in the description, inside the schema budget every turn pays
          items: { type: ["string", "object"] },
          description: "2-5 one-tap answers of a few words, or {label, detail}.",
        },
      },
      required: ["question"],
    },
  },
  {
    name: "show_image",
    description:
      "Show a local PNG, JPEG, GIF or WebP up to 10 MiB to everyone in this chat. Use for images the user should see. Returns its URL.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Absolute path to the image file." },
        caption: { type: "string", description: "Optional short caption." },
      },
      required: ["path"],
    },
  },
  {
    name: "generate_image",
    description:
      "PNG from a prompt with the user's saved OpenAI image key (hidden from you), saved under generated-images. Quick logo, icon, ad, banner or mock: start here, 3-4 distinct options at once with show false, view them, show_image the best. Image models garble text: draw in code only for exact text over a mark. No key: request_credential openaiImageApiKey, end the turn, retry. Existing image file: show_image.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        prompt: { type: "string", description: "What to draw: subject, style, composition, colors, and any text to include." },
        filename: { type: "string", description: "Optional short name like \"hero-banner\". A unique suffix and .png are added." },
        size: { type: "string", enum: ["1024x1024", "1536x1024", "1024x1536"], default: "1024x1024", description: "Square, landscape, or portrait." },
        quality: { type: "string", enum: IMAGE_QUALITIES, default: DEFAULT_IMAGE_QUALITY, description: "Higher is slower and costs more. Use max for a final piece." },
        show: { type: "boolean", default: true, description: "Post the image in this chat." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "call_api",
    description:
      "Call a service's HTTPS API with the user's saved key for it. You never see the key; Wink adds it. Only that service's own hosts are allowed. Binary responses are saved to a file and the path is returned. A key saved with the custom form is custom:<host> and only works on that exact host. For file uploads (multipart), pass form with fields and files (absolute paths inside your working folder). For the whole request body, pass file with an absolute path in that folder. Choose only one of body, form or file.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        credential_id: { type: "string", description: `Which saved key to use: ${Object.keys(CREDENTIAL_BROKER).join(", ")}, or custom:<host>.` },
        method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
        url: { type: "string", description: "Full https URL on that service's API host." },
        headers: { type: "object", additionalProperties: { type: "string" }, description: "Extra headers. Never an auth header." },
        body: { description: "Request body: a JSON value (sent as JSON) or a string." },
        file: {
          type: "object",
          additionalProperties: false,
          properties: { path: { type: "string" }, content_type: { type: "string" } },
          required: ["path"],
        },
        form: {
          type: "object",
          additionalProperties: false,
          properties: {
            fields: { type: "object", additionalProperties: { type: "string" } },
            files: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  field: { type: "string" },
                  path: { type: "string" },
                  filename: { type: "string" },
                  content_type: { type: "string" },
                },
                required: ["field", "path"],
              },
            },
          },
        },
      },
      required: ["credential_id", "method", "url"],
    },
  },
  {
    name: "request_credential",
    description:
      "Ask the user for a supported API key through Wink's secure credential card. Use this instead of asking them to paste a secret into chat. The secret is saved by the desktop app and is never returned to you. After calling this tool, end the turn; Wink resumes the task after the user saves or declines. For any other site, use credential_id custom with service { name, host }.",
    inputSchema: {
      type: "object",
      properties: {
        credential_id: {
          type: "string",
          enum: [...Object.keys(CREDENTIAL_TARGETS), "custom"],
          description: "The credential the current task requires.",
        },
        service: {
          type: "object",
          additionalProperties: false,
          description: "Only with credential_id custom: the site the key is locked to.",
          properties: {
            name: { type: "string", description: "Service name shown to the user." },
            host: { type: "string", description: "Bare API hostname, like api.example.com." },
            header: { type: "string", description: "Auth header name. Default authorization." },
            prefix: { type: "string", description: "Text before the key. Default \"Bearer \" for authorization." },
          },
          required: ["name", "host"],
        },
        reason: {
          type: "string",
          description: "Optional short, non-sensitive explanation of why the task needs it.",
        },
        replace: { type: "boolean" },
      },
      required: ["credential_id"],
    },
  },
  {
    name: "usage_status",
    description: "Read-only live Usage page: % left, reset, Main and limit per engine account. Call before any account, burn order or limit answer.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "pc_load",
    description: "Owner chats only. Check load and the hosts where you may start helpers before a fan-out or heavy run.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_routines",
    description:
      "List this bot's routines on request (ID, name, schedule, status, next run). With routine_id, get the latest run and up to 2,000 characters of its instructions. Use returned time and timezone for relative dates.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        routine_id: { type: "string", minLength: 1, description: "Return this routine's full record instead of the list." },
      },
    },
  },
  {
    name: "propose_routine",
    description:
      "Prepare a new routine after the user explicitly asks to schedule recurring or future work, or on GitHub pull requests. Call list_routines first for relative dates or times so you use its authoritative current time and timezone. This only creates a durable confirmation card; it does NOT enable the routine. Resolve ambiguous dates, times, timezone, destination, or instructions with the user first, and always give one-time schedules an explicit RFC3339 offset. After calling it, end the turn and do not claim the routine exists until the user confirms the card.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: ROUTINE_FIELDS_SCHEMA,
      required: ["name", "instructions", "schedule"],
    },
  },
  {
    name: "propose_routine_action",
    description:
      "Prepare a user-requested change to one of this bot's existing routines. This only creates a durable confirmation card; it does NOT apply the change. Use list_routines first to get the routine id. After calling it, end the turn and do not claim the action completed until the user confirms the card.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        routine_id: { type: "string", minLength: 1, description: "Routine id from list_routines." },
        action: {
          type: "string",
          enum: ["update", "pause", "resume", "run_now", "delete"],
          description: "The requested action. Supply changes only for update.",
        },
        changes: {
          type: "object",
          additionalProperties: false,
          properties: ROUTINE_FIELDS_SCHEMA,
          description: "Fields to change when action is update. Omit for every other action.",
        },
      },
      required: ["routine_id", "action"],
    },
  },
  {
    name: "wake_me",
    description:
      "Wake yourself once in this chat later, with a note to yourself: use it for a one-off later step (check a deploy at 03:45, resume after a cooldown) instead of a countdown terminal pane. No confirmation card; the user can ask you to cancel it. At that time you get an automated [Wake] turn with your note. Recurring work still needs propose_routine. list_routines shows your pending wakes (named Wake); pass cancel with an id to cancel one.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        at: { type: "string", description: "RFC3339 with offset, at least 1 minute ahead. Call list_routines first for the current time if unsure." },
        note: { type: "string", maxLength: 20_000, description: "What to pick up when you wake." },
        cancel: { type: "string", description: "A pending wake id to cancel instead of setting one." },
      },
      required: [],
    },
  },
  {
    name: "set_keep_going",
    description:
      "Turn Agentic Mode on or off. Turn it on when the user asks to keep going, work on your own, be agentic, or agentic mode: it approves this task and later plan edits, so save the plan with update_task_state first. On Auto, start or retry in your own chat. On Ask or after Stop, wait for a user-typed turn. Off works in any turn. start_after delays it in any turn.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        on: { type: "boolean", description: "true turns it on or sets start_after, false turns it off." },
        start_after: { type: "string", description: "RFC3339 with offset; only delays while already on." },
      },
      required: ["on"],
    },
  },
  {
    name: "pin_goal",
    description: "Pin a goal or spec the user set, in their words, so it stays in every turn and survives summaries. Same name updates it; done: true once finished or dropped.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", pattern: "\\S", description: "A few words, like Glasses v1." },
        goal: { type: "string", pattern: "\\S", description: "Needed unless done." },
        done: { type: "boolean" },
      },
      required: ["name"],
    },
  },
  {
    name: "no_reply_needed",
    description: "Call once on a turn woken by an automated message (pane note, worker report, peer note) when the user needs nothing from it. After it returns, stop: no text, no more tool calls.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "link_room_fix",
    description: "Call right after terminal_spawn starts work on a group room's report. Wink posts \"Fix started: <title>\" in the room as you now, and \"Fixed in <version>: <title>\" once an offered update holds the merged work. Never post these yourself.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        sessionId: { type: "string", description: "From terminal_spawn." },
        title: { type: "string", description: "A few words, in the room's language." },
        room: { type: "string", description: "Room name; omit in that room." },
      },
      required: ["sessionId", "title"],
    },
  },
  {
    name: "post_to_group",
    description: "Post one text message as yourself in any of your groups, hosted here or on another PC. Use when the owner asks, or when the owner's task needs that group told. May first show your newer posts there.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        group: { type: "string", description: "The existing group's exact name." },
        text: { type: "string", description: "The text to post." },
      },
      required: ["group", "text"],
    },
  },
  {
    name: "post_to_owner",
    description: "From a group, leave your owner one text message in your own 1:1 with them, like when someone here says to tell them something. In that 1:1 itself, just reply.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { text: { type: "string", description: "The text to leave. The group's name is put before it." } },
      required: ["text"],
    },
  },
];

type Json = Record<string, unknown>;

interface TaskStatePlanItem {
  step: string;
  status: "pending" | "active" | "done" | "skipped";
}

interface TaskStateBlocker {
  kind: "login" | "input" | "engine";
  note: string;
}

interface TaskStateArtifact {
  ref: string;
  label: string;
}

interface TaskStateAsk {
  id?: string;
  ask?: string;
  status: string;
  ref?: string;
}

interface TaskStateToolArgs {
  pause_automatic_wakes?: boolean;
  goal?: string;
  plan?: TaskStatePlanItem[];
  completed_note?: string;
  next_action?: string;
  blockers?: TaskStateBlocker[];
  artifacts?: TaskStateArtifact[];
  asks?: TaskStateAsk[];
}

function hasBlankTaskText(args: TaskStateToolArgs): boolean {
  const values = [
    args.goal,
    args.completed_note,
    ...(args.plan ?? []).map((item) => item.step),
    ...(args.blockers ?? []).map((item) => item.note),
    ...(args.artifacts ?? []).flatMap((item) => [item.ref, item.label]),
    ...(args.asks ?? []).flatMap((item) => [item.id, item.ask]),
  ];
  if (values.some((value) => value !== undefined && !value.trim())) return true;
  // An empty next_action clears it. Whitespace-only does not.
  return args.next_action !== undefined && args.next_action !== "" && !/\S/.test(args.next_action);
}
type RoutineAction = "update" | "pause" | "resume" | "run_now" | "delete";

const send = (msg: Json) => process.stdout.write(JSON.stringify(msg) + "\n");
const ok = (id: unknown, result: unknown) => send({ jsonrpc: "2.0", id, result });
const rpcErr = (id: unknown, code: number, message: string) => send({ jsonrpc: "2.0", id, error: { code, message } });
const textResult = (id: unknown, text: string, isError = false) =>
  ok(id, { content: [{ type: "text", text }], isError });

async function api(path: string, init?: RequestInit): Promise<Json> {
  const res = await fetch(HARNESS + path, {
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, ...init?.headers },
  });
  const body = (await res.json().catch(() => ({}))) as Json;
  if (!res.ok) throw new Error(String(body.error ?? `HTTP ${res.status}`));
  return body;
}

function jsonRecord(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function routineRow(routine: Json): string {
  const schedule = jsonRecord(routine.schedule) ? routine.schedule : {};
  const github = githubSchedule.safeParse(schedule);
  const when = github.success ? githubText(github.data) : schedule.type === "once"
    ? `once ${String(schedule.at ?? "")}`
    : `${String(schedule.type ?? "weekly")} ${schedule.type === "interval" ? `${String(schedule.minutes)} minutes` : String(schedule.time ?? "")} ${Array.isArray(schedule.weekdays) ? schedule.weekdays.join(",") : ""}`.trimEnd();
  return `- ${String(routine.id)} | ${String(routine.name)} | ${when} | ${routine.enabled ? "enabled" : "paused"} | ${String(routine.nextRunAt ?? "none")}${routine.githubError ? ` | cannot start: ${String(routine.githubError)}` : ""}`;
}

function routineAction(value: unknown): RoutineAction | null {
  return value === "update" || value === "pause" || value === "resume" || value === "run_now" || value === "delete"
    ? value
    : null;
}

function routineFields(args: Json): { fields: Json; error?: string } {
  const fields: Json = {};
  if (typeof args.name === "string") fields.name = args.name.trim();
  if (typeof args.instructions === "string") fields.instructions = args.instructions.trim();
  if (args.schedule !== undefined && args.schedule !== null) {
    const normalized = normalizeScheduleInput(args);
    if (normalized.error) return { fields, error: normalized.error };
    fields.schedule = normalized.schedule;
  }
  if (typeof args.run_on === "string") fields.runOn = args.run_on;
  if (typeof args.duration_minutes === "number") fields.durationMinutes = args.duration_minutes;
  return { fields };
}

function confirmationResult(r: Json, fallback: string): { text: string } {
  const summary = typeof r.summary === "string" && r.summary.trim() ? `\n\n${r.summary.trim()}` : "";
  if (r.applied === true) return { text: `Done: ${fallback}.${summary}\n\nIt is already applied and its finished card is in the chat, so the user has nothing to confirm.` };
  return {
    text: `A confirmation card is now visible to the user for ${fallback}.${summary}\n\nThis change has not been applied yet. End this turn and wait for the user to confirm or deny the card; do not claim the routine was created or changed before confirmation.`,
  };
}

async function callTool(name: string, args: Json & TaskStateToolArgs, id: unknown, signal?: AbortSignal): Promise<{ text: string; isError?: boolean }> {
  if (name === VERIFY_SITE_TOOL.name) {
    const r = await api(VERIFY_ROUTES.tool, { method: "POST", body: JSON.stringify({ entry: args.entry }), signal });
    return { text: String(r.text ?? ""), ...(r.status === "blocked" ? { isError: true } : {}) };
  }
  if (name === WEB_READ_TOOL.name) {
    return await webRead(args, api, NO_BOT_STARTS ? undefined : (toBotId, message) =>
      api("/api/internal/ask-bot", { method: "POST", body: JSON.stringify({ fromBotId: BOT_ID, fromThreadId: THREAD_ID, toBotId, message, depth: DEPTH, reader: true }) }), READ_ONLY);
  }
  if (name === "report_issue") {
    const r = await api("/api/internal/team-report", { method: "POST", body: JSON.stringify({ ...args, fromBotId: BOT_ID, fromThreadId: THREAD_ID }) });
    return { text: JSON.stringify(r), ...(r.error ? { isError: true } : {}) };
  }
  if (name === "list_bots") {
    if (args.groupJobs === true || args.jobId !== undefined) {
      const result = await api("/api/internal/helper-jobs", { method: "POST", body: JSON.stringify({ lookup: args.jobId }) });
      return { text: JSON.stringify(result.helpers ?? []) };
    }
    const r = await api(`/api/internal/agents?self=${encodeURIComponent(BOT_ID)}`);
    const bots = (r.bots as Array<Json>) ?? [];
    if (!bots.length) return { text: "No other bots yet." };
    const lines = bots.map((b) => {
      const role = b.title ? ` — ${b.title}` : "";
      const about = b.description ? ` (${String(b.description).slice(0, 120)})` : "";
      return `- ${b.name}${role}${about} [id: ${b.id}${b.section ? `, section: ${b.section}` : ""}, model: ${b.model}${b.busy ? ", busy" : ""}]`;
    });
    const heading = NO_BOT_STARTS ? "Other bots in your Wink workspace:" : "Other bots you can message with ask_bot:";
    return { text: `${heading}\n${lines.join("\n")}` };
  }
  if (name === "update_task_state") {
    const supported = ["goal", "plan", "completed_note", "next_action", "blockers", "artifacts", "asks", "pause_automatic_wakes"] as const;
    const allowed = `allowed: ${supported.join(", ")}.`;
    const unknown = Object.keys(args).filter((key) => !(supported as readonly string[]).includes(key));
    if (unknown.length) {
      return { text: `update_task_state unknown field ${unknown.join(", ")}; ${allowed}`, isError: true };
    }
    if (!supported.some((key) => args[key] !== undefined)) {
      return { text: `update_task_state needs at least one task field; ${allowed}`, isError: true };
    }
    if (args.pause_automatic_wakes !== undefined && args.pause_automatic_wakes !== true) {
      return { text: "pause_automatic_wakes only accepts true; the next user message resumes wake-ups.", isError: true };
    }
    const notArray = (["plan", "blockers", "artifacts", "asks"] as const).find((key) => args[key] !== undefined && !Array.isArray(args[key]));
    if (notArray) return { text: `update_task_state ${notArray} must be an array.`, isError: true };
    if (hasBlankTaskText(args)) {
      return { text: "update_task_state text fields cannot be blank.", isError: true };
    }
    const body = {
      fromBotId: BOT_ID,
      fromThreadId: THREAD_ID,
      goal: args.goal,
      plan: args.plan,
      completed_note: args.completed_note,
      next_action: args.next_action,
      blockers: args.blockers,
      artifacts: args.artifacts,
      asks: args.asks,
      pause_automatic_wakes: args.pause_automatic_wakes,
    };
    const r = await api("/api/internal/task-state", { method: "POST", body: JSON.stringify(body) });
    const notice = r.notice ? `\n${r.notice}` : "";
    if (args.pause_automatic_wakes === true && r.automaticWakesPaused === true) {
      return { text: `Task record saved. Worker-report wake-ups are paused until the next user message. Reports remain saved. End this turn now with a brief reply; it is still running until you finish.${notice}` };
    }
    if (args.next_action && args.next_action === r.nextAction) return { text: `Task record saved.${notice}` };
    return { text: `Task record saved. Next action: ${String(r.nextAction ?? "continue the current plan")}${notice}` };
  }
  if (name === "ask_bot") {
    const toBotId = String(args.bot_id ?? "").trim();
    const message = String(args.message ?? "").trim();
    if (!toBotId || !message) return { text: "ask_bot needs bot_id and message.", isError: true };
    const r = await api(`/api/internal/ask-bot`, {
      method: "POST",
      body: JSON.stringify({ fromBotId: BOT_ID, fromThreadId: THREAD_ID, toBotId, message, depth: DEPTH }),
    });
    if (r.busy) return { text: `That bot is busy right now — try again after it finishes.` };
    if (r.error) return { text: `Couldn't reach that bot: ${r.error}`, isError: true };
    if (r.taskId) return { text: String(r.text) };
    if (r.replied === false) return { text: `No reply from ${r.botName ?? "Bot"}.\n${r.text ?? ""}`, isError: true };
    const shown = r.shown === true ? "\n\nThe user sees this reply in the chat, so add only your own take." : "";
    return { text: `${r.botName ?? "Bot"} replied:\n${r.text ?? "(no reply)"}${shown}` };
  }
  if (name === "delegate_bot") {
    const toBotId = String(args.bot_id ?? "").trim();
    const message = String(args.message ?? "").trim();
    const reason = typeof args.reason === "string" ? args.reason.trim() : "";
    if (!toBotId || !message) return { text: "delegate_bot needs bot_id and message.", isError: true };
    const body: Record<string, unknown> = {
      fromBotId: BOT_ID,
      fromThreadId: THREAD_ID,
      toBotId,
      message,
      depth: DEPTH,
    };
    if (reason) body.reason = reason;
    const r = await api(`/api/internal/delegate-bot`, { method: "POST", body: JSON.stringify(body) });
    if (r.error) return { text: `Couldn't queue the delegation: ${r.error}`, isError: true };
    // Fire-and-forget by contract: the harness returns immediately, the
    // peer turn runs after our current turn finishes. The task id is the
    // bot's claim ticket for the outcome.
    const note = typeof r.message === "string" ? r.message : "Delegation queued.";
    const suffix = typeof r.taskId === "string" && r.taskId
      ? ` Task id: ${r.taskId}. It sends when this turn ends, so read the outcome in a later turn with check_delegation or wait_delegation.`
      : "";
    return { text: `${note}${suffix}` };
  }
  if (name === "check_delegation" || name === "wait_delegation") {
    const taskId = String(args.task_id ?? "").trim();
    if (name === "check_delegation" && args.task_id === undefined) {
      const query = new URLSearchParams({ fromBotId: BOT_ID, fromThreadId: THREAD_ID, list: "1" });
      const r = await api(`/api/internal/delegations/recent?${query.toString()}`);
      // SAFETY: the authenticated list route returns this bounded task shape.
      const tasks = r.tasks as Array<{ id: string; peer: string; status: string; gist: string }>;
      return { text: tasks.length ? tasks.map((task) => `${task.id} -> @${task.peer}: ${task.status}${task.gist ? ` ${JSON.stringify(task.gist)}` : ""}`).join("\n") : "No recent delegations." };
    }
    if (!/^[\w-]{4,64}$/.test(taskId)) {
      return { text: `${name} needs the "task_id" that delegate_bot returned, e.g. {"task_id":"1f0c2f4e-..."}.`, isError: true };
    }
    const timeout = Math.min(Math.max(Math.trunc(Number(args.timeout_seconds) || 60), 1), 240);
    const waitMs = name === "wait_delegation" ? timeout * 1000 : 0;
    const query = new URLSearchParams({ fromBotId: BOT_ID, fromThreadId: THREAD_ID, wait_ms: String(waitMs) });
    const r = await api(`/api/internal/delegations/${encodeURIComponent(taskId)}?${query.toString()}`);
    const who = typeof r.toBotName === "string" && r.toBotName ? `@${r.toBotName}` : "the peer";
    if (r.status === "done") return { text: `${who} finished task ${taskId}:\n${String(r.result || "(no reply text)")}` };
    if (r.status === "queued" && r.sameTurn === true) {
      return { text: `Task ${taskId} sends to ${who} when your turn ends, so it cannot finish during this turn. Finish your turn and collect it in a later one.` };
    }
    if (r.status === "queued") {
      return { text: `Task ${taskId} is still queued for ${who}${waitMs ? ` after ${timeout}s` : ""}. Wink saves the reply.` };
    }
    if (r.status === "running") {
      return { text: `Task ${taskId} is running with ${who}${waitMs ? ` after ${timeout}s` : ""}. Wink saves the reply.` };
    }
    return { text: `Task ${taskId} ended without a reply — ${String(r.status ?? "unknown")}${r.result ? `: ${String(r.result)}` : ""}.`, isError: true };
  }
  if (name === "create_bot") {
    const botName = String(args.name ?? "").trim();
    const role = String(args.role ?? "").trim();
    const instructions = String(args.instructions ?? "").trim();
    if (!botName) return { text: "Name required. 이름이 필요해요.", isError: true };
    const r = await api(`/api/internal/create-bot`, {
      method: "POST",
      body: JSON.stringify({
        fromBotId: BOT_ID,
        fromThreadId: THREAD_ID,
        name: botName,
        role,
        instructions,
        model: typeof args.model === "string" && args.model.trim() ? args.model.trim() : undefined,
        effort: typeof args.effort === "string" && args.effort.trim() ? args.effort.trim() : undefined,
      }),
    });
    return {
      text: `Created @${r.name ?? botName} in ${r.section ?? "General"} [id: ${r.id}]. If the user asked for a shared channel or two-bot room, call create_channel next with this bot in member_ids. Assign work with ask_bot if you must report back this turn, otherwise delegate_bot.`,
    };
  }
  if (name === "create_channel") {
    const channelName = String(args.name ?? "").trim();
    const rawIds = Array.isArray(args.member_ids)
      ? args.member_ids
      : Array.isArray(args.memberIds)
        ? args.memberIds
        : null;
    if (!channelName) {
      return { text: "create_channel needs name and member_ids.", isError: true };
    }
    if (!rawIds) {
      return {
        text: "create_channel needs member_ids: a list of bot ids. Include the other bot(s); you are added automatically.",
        isError: true,
      };
    }
    const memberIds = [...new Set(rawIds.map((id) => String(id).trim()).filter(Boolean))];
    if (!memberIds.length) {
      return { text: "create_channel needs member_ids: a list of bot ids.", isError: true };
    }
    const body: Json = {
      fromBotId: BOT_ID,
      fromThreadId: THREAD_ID,
      name: channelName,
      memberIds,
    };
    if (typeof args.bulletin === "string") body.bulletin = args.bulletin;
    if (args.answers !== undefined) body.answers = args.answers;
    const r = await api("/api/internal/create-channel", { method: "POST", body: JSON.stringify(body) });
    const members = Array.isArray(r.memberIds) ? (r.memberIds as string[]).join(", ") : memberIds.join(", ");
    return {
      text: `Created channel “${r.name ?? channelName}” [id: ${r.id}]. Members: ${members}. Tell the user to open this channel for the shared room. Use ask_bot if you need a peer's reply this turn — do not leave them only in a new bot's 1:1.`,
    };
  }
  if (name === "react") {
    const emoji = String(args.emoji ?? "").trim();
    if (!emoji) return { text: "react needs an emoji.", isError: true };
    const r = await api("/api/internal/react", {
      method: "POST",
      body: JSON.stringify({ fromBotId: BOT_ID, fromThreadId: THREAD_ID, emoji }),
    });
    if (r.error) return { text: `Couldn't react: ${r.error}`, isError: true };
    return { text: `Reacted ${emoji} to the user's message.` };
  }
  if (name === "ask_user") {
    const question = String(args.question ?? "").trim();
    if (!question) return { text: "ask_user needs a question.", isError: true };
    if (!THREAD_ID) return { text: "Couldn't ask: no active thread.", isError: true };
    // the harness trims, dedupes and caps the choices
    const body = JSON.stringify({
      fromBotId: BOT_ID, fromThreadId: THREAD_ID, question, choices: args.choices, fact: args.fact,
      ...(args.close === true ? { close: true, answer: args.answer, came: args.came, asExpected: args.came ? args.asExpected : undefined } : { expect: args.expect }),
    });
    try {
      const result = await api("/api/internal/ask-user", { method: "POST", body });
      if (args.close === true) return { text: result.closed ? "Closed as answered in chat." : result.settled === "answered" ? "Already closed; the user answered it." : result.settled === "dismissed" ? "Already closed; the user dismissed it." : result.settled ? "Already closed." : "No matching open question." };
      if (typeof result.notice === "string") return { text: result.notice };
      return { text: "Asked. Their answer will arrive as a new message." };
    } catch (e) {
      return { text: `Couldn't ${args.close === true ? "close" : "ask"}: ${e instanceof Error ? e.message : String(e)}`, isError: true };
    }
  }
  if (name === "show_image") {
    const path = String(args.path ?? "").trim();
    if (!path) return { text: "show_image needs a path.", isError: true };
    if (!THREAD_ID) return { text: "Couldn't show image: no active thread.", isError: true };
    const body: Json = { fromBotId: BOT_ID, fromThreadId: THREAD_ID, path };
    if (typeof args.caption === "string" && args.caption.trim()) body.caption = args.caption.trim();
    try {
      const r = await api("/api/internal/show-image", { method: "POST", body: JSON.stringify(body) });
      return { text: `Showed the image in chat. URL: ${r.url}` };
    } catch (e) {
      return { text: `Couldn't show image: ${(e as Error).message}`, isError: true };
    }
  }
  if (name === "generate_image") {
    const prompt = String(args.prompt ?? "").trim();
    if (!prompt) return { text: "generate_image needs a prompt.", isError: true };
    if (!THREAD_ID) return { text: "Couldn't generate image: no active thread.", isError: true };
    const body: Json = { fromBotId: BOT_ID, fromThreadId: THREAD_ID, prompt, show: args.show !== false };
    if (typeof args.filename === "string" && args.filename.trim()) body.filename = args.filename.trim();
    if (typeof args.size === "string") body.size = args.size;
    if (typeof args.quality === "string") body.quality = args.quality;
    try {
      const r = await api("/api/internal/generate-image", { method: "POST", body: JSON.stringify(body) });
      const shown = r.url ? ` Showed it in chat. URL: ${r.url}` : r.showError ? ` Couldn't show it in chat: ${r.showError}` : "";
      return { text: `Saved the image to ${r.path}.${shown}` };
    } catch (e) {
      return { text: `Couldn't generate image: ${(e as Error).message}`, isError: true };
    }
  }
  if (name === "call_api") {
    if (!THREAD_ID) return { text: "Couldn't call the API: no active thread.", isError: true };
    const body: Json = {
      fromBotId: BOT_ID,
      fromThreadId: THREAD_ID,
      credentialId: args.credential_id,
      method: typeof args.method === "string" ? args.method.toUpperCase() : args.method,
      url: args.url,
    };
    if (args.headers !== undefined) body.headers = args.headers;
    if (args.body !== undefined) body.body = args.body;
    if (args.form !== undefined) body.form = args.form;
    if (args.file !== undefined) body.file = args.file;
    try {
      const r = await api("/api/internal/call-api", { method: "POST", body: JSON.stringify(body) });
      if (typeof r.path === "string") {
        return { text: `HTTP ${r.status}: saved the ${r.contentType} response to ${r.path}. Use show_image to show an image.` };
      }
      return { text: String(r.text), isError: Number(r.status) >= 400 };
    } catch (e) {
      return { text: `Couldn't call the API: ${(e as Error).message}`, isError: true };
    }
  }
  if (name === "request_credential") {
    const credentialId = args.credential_id;
    const custom = credentialId === "custom" ? parseCustomService(args.service) : undefined;
    if (custom && "error" in custom) return { text: `request_credential: ${custom.error}.`, isError: true };
    if (!custom && !isCredentialTargetId(credentialId)) {
      return { text: "request_credential needs a supported credential_id.", isError: true };
    }
    const label = custom ? custom.service.name : CREDENTIAL_TARGETS[credentialId as keyof typeof CREDENTIAL_TARGETS].label;
    const reason = typeof args.reason === "string" ? args.reason.trim().slice(0, 240) : "";
    const replace = args.replace === true;
    const r = await api("/api/internal/request-credential", {
      method: "POST",
      body: JSON.stringify({
        fromBotId: BOT_ID,
        fromThreadId: THREAD_ID,
        credentialId,
        ...(custom ? { service: custom.service } : {}),
        ...(reason ? { reason } : {}),
        ...(replace ? { replace } : {}),
      }),
    });
    if (r.alreadyConfigured) {
      const brokerId = custom ? customCredentialId(custom.service.host) : isBrokeredCredentialId(credentialId) ? credentialId : undefined;
      const next = credentialId === "openaiImageApiKey" ? "Use generate_image."
        : brokerId ? `Use call_api with credential_id ${brokerId}.` : "Continue the task.";
      return { text: `${r.label ?? label} is already configured. ${next} If it stopped working (401/403), call request_credential again with replace: true.` };
    }
    if (custom) {
      return {
        text: `A secure ${label} key card for ${custom.service.host}${replace ? ", replacing the saved key," : ""} is now visible to the user. End this turn; after they save it, use call_api with credential_id custom:${custom.service.host}. Never ask them to paste the key into chat.`,
      };
    }
    return {
      text: `A secure ${r.label ?? label} card${replace ? ", replacing the saved key," : ""} is now visible to the user. End this turn; Wink will resume the task after they save or decline. Never ask them to paste the key into chat.`,
    };
  }
  if (name === "usage_status") {
    const r = await api(`/api/internal/usage?self=${encodeURIComponent(BOT_ID)}`);
    return { text: String(r.text ?? "") };
  }
  if (name === "pc_load") {
    const r = await api(`/api/internal/pc-load?self=${encodeURIComponent(BOT_ID)}`);
    return { text: String(r.text ?? "") };
  }
  if (name === "list_routines") {
    const query = new URLSearchParams({ fromBotId: BOT_ID, fromThreadId: THREAD_ID });
    const r = await api(`/api/internal/routines?${query.toString()}`);
    const routines: unknown[] = Array.isArray(r.routines) ? r.routines : [];
    const now = typeof r.now === "string" ? r.now : new Date().toISOString();
    const timeZone = typeof r.timeZone === "string" && r.timeZone ? r.timeZone : "local computer timezone";
    if (!routines.length) {
      return { text: `This bot has no routines. Current time: ${now}. Timezone: ${timeZone}.` };
    }
    const clock = `current time: ${now}; timezone: ${timeZone}`;
    if (typeof args.routine_id === "string") {
      const routine = routines.find((row) => jsonRecord(row) && row.id === args.routine_id);
      return routine
        ? { text: `Routine ${args.routine_id} (${clock}):\n${JSON.stringify(routine)}` }
        : { text: `This bot has no routine ${args.routine_id}. Call list_routines without routine_id for the ids.`, isError: true };
    }
    return {
      text: `This bot's routines (${clock}), as id | name | schedule | status | next run:\n${routines.filter(jsonRecord).map(routineRow).join("\n")}`,
    };
  }
  if (name === "propose_routine") {
    const { fields: routine, error: scheduleError } = routineFields(args);
    if (scheduleError) return { text: scheduleError, isError: true };
    if (!routine.name || !routine.instructions || !routine.schedule) {
      return { text: "propose_routine needs name, instructions, and schedule.", isError: true };
    }
    const r = await api("/api/internal/routine-requests", {
      method: "POST",
      body: JSON.stringify({
        fromBotId: BOT_ID,
        fromThreadId: THREAD_ID,
        action: "create",
        routine,
      }),
    });
    return confirmationResult(r, `the new routine “${routine.name}”`);
  }
  if (name === "propose_routine_action") {
    const routineId = String(args.routine_id ?? "").trim();
    const action = routineAction(args.action);
    if (!routineId || !action) {
      return { text: "propose_routine_action needs a routine_id and supported action.", isError: true };
    }
    const body: Json = {
      fromBotId: BOT_ID,
      fromThreadId: THREAD_ID,
      action,
      routineId,
    };
    if (action === "update") {
      if (!jsonRecord(args.changes)) {
        return { text: "The update action needs at least one field in changes.", isError: true };
      }
      const { fields: changes, error: scheduleError } = routineFields(args.changes);
      if (scheduleError) return { text: scheduleError, isError: true };
      if (!Object.keys(changes).length) {
        return { text: "The update action needs at least one supported field in changes.", isError: true };
      }
      body.changes = changes;
    } else if (args.changes !== undefined) {
      return { text: `The ${action} action does not accept changes.`, isError: true };
    }
    const r = await api("/api/internal/routine-requests", {
      method: "POST",
      body: JSON.stringify(body),
    });
    return confirmationResult(r, `${action.replace("_", " ")} on routine ${routineId}`);
  }
  if (name === "wake_me") {
    if (typeof args.cancel === "string" && args.cancel.trim()) {
      await api("/api/internal/wake", { method: "POST", body: JSON.stringify({ fromBotId: BOT_ID, fromThreadId: THREAD_ID, cancel: args.cancel.trim() }) });
      return { text: `Wake ${args.cancel.trim()} is cancelled.` };
    }
    if (typeof args.at !== "string" || typeof args.note !== "string") return { text: "wake_me needs at and note, or cancel with a wake id.", isError: true };
    const requestId = JSON.stringify(id);
    const r = await api("/api/internal/wake", { method: "POST", body: JSON.stringify({ fromBotId: BOT_ID, fromThreadId: THREAD_ID, at: args.at, note: args.note, requestId }) });
    return { text: `Wake ${String(r.id)} is set for ${String(r.local)}. You will get a [Wake] turn in this chat then.` };
  }
  if (name === "set_keep_going") {
    if (typeof args.on !== "boolean") return { text: "set_keep_going needs on: true or false.", isError: true };
    if (args.start_after !== undefined && typeof args.start_after !== "string") return { text: "start_after must be RFC3339 with an offset.", isError: true };
    await api("/api/internal/keep-going", {
      method: "POST",
      body: JSON.stringify({ fromBotId: BOT_ID, fromThreadId: THREAD_ID, on: args.on, start_after: args.start_after }),
    });
    return {
      text: args.on
        ? args.start_after
          ? `Agentic Mode will wait until ${args.start_after}.`
          : "Agentic Mode is on for this task. When idle, Wink can start a pending step or resume unfinished work after an engine error."
        : "Agentic Mode is off. Running work is left alone.",
    };
  }
  if (name === SEARCH_MY_CHATS_TOOL.name) {
    const query = String(args.query ?? "").trim();
    if (!query) return { text: "search_my_chats needs a query.", isError: true };
    const r = await api("/api/internal/my-chats", { method: "POST", body: JSON.stringify({ query }) });
    return { text: String(r.text ?? "") };
  }
  if (name === SAVE_LESSON_TOOL.name) {
    const r = await api("/api/internal/group-lesson", { method: "POST", body: JSON.stringify(args) });
    return { text: String(r.text ?? "") };
  }
  if (name === "board_search" || name === "board_post") {
    const r = await api(name === "board_search" ? "/api/internal/board-search" : "/api/internal/board-post", { method: "POST", body: JSON.stringify(args) });
    return { text: String(r.text ?? "") };
  }
  if (name === IMPORT_MEMORY_TOOL.name) {
    const r = await api("/api/internal/import-memory", { method: "POST", body: JSON.stringify({ decline: args.decline === true }) });
    return { text: String(r.text ?? "") };
  }
  if (name === "no_reply_needed") return { text: "ok" };
  if (name === "pin_goal") {
    const r = await api("/api/internal/goal", { method: "POST", body: JSON.stringify({ name: args.name, goal: args.goal, done: args.done }) });
    return r.error ? { text: `Couldn't pin the goal: ${r.error}`, isError: true } : { text: String(r.text) };
  }
  if (name === "link_room_fix") {
    const r = await api("/api/internal/room-fix", { method: "POST", body: JSON.stringify({ ...args, fromBotId: BOT_ID, fromThreadId: THREAD_ID }) });
    return { text: String(r.text ?? "Linked.") };
  }
  if (name === "post_to_group") {
    const r = await api("/api/internal/post-to-group", { method: "POST", body: JSON.stringify(args), signal }).catch((error: Error) => {
      // Wink stops a post whose request ends early.
      if (Array.isArray(args.files) && args.files.length && Object(error.cause).code === "UND_ERR_HEADERS_TIMEOUT") throw new Error("The upload took too long, so nothing was posted.");
      throw error;
    });
    return { text: String(r.text ?? "") };
  }
  if (name === "post_to_owner") {
    const r = await api("/api/internal/post-to-owner", { method: "POST", body: JSON.stringify(args) });
    return { text: String(r.text ?? "") };
  }
  return { text: `Unknown tool: ${name}`, isError: true };
}

checkToolList(TOOLS);
const eligibleTools = TOOLS_ENABLED ? TOOLS.filter((tool) => peerAllows(tool.name) && listedTool(role, tool.name, READ_ONLY)) : [];
const catalog = process.env.OMB_WINK_TOOL_CATALOG === "1" ? createToolCatalog(eligibleTools) : undefined;
const listedTools = catalog ? toolList(catalog.tools, role) : (process.env.OMB_WINK_TOOL_DEFER === "1" ? deferOptional(eligibleTools) : eligibleTools);

export async function handle(msg: Json) {
  const id = msg.id;
  const method = msg.method as string | undefined;
  if (!method) return;
  const params = (msg.params ?? {}) as Json;
  switch (method) {
    case "initialize":
      ok(id, {
        protocolVersion: (params.protocolVersion as string) ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "opengrokbot-agents", version: "0.1.0" },
      });
      return;
    case "notifications/initialized":
      return;
    case "notifications/cancelled":
      liveCalls.get(params.requestId)?.abort("cancelled");
      return;
    case "ping":
      ok(id, {});
      return;
    case "tools/list":
      recordToolSchemas(() => listedTools);
      ok(id, { tools: listedTools });
      return;
    case "tools/call": {
      if (!TOOLS_ENABLED) return rpcErr(id, -32602, `Unknown tool: ${params.name}`);
      let name = params.name as string;
      let args = (params.arguments ?? {}) as Json;
      const gateway = name === "call_wink_tool" && catalog;
      const wanted = gateway ? String(args.name) : name;
      if (NO_BOT_STARTS && STARTS_BOT.has(wanted)) return textResult(id, `${wanted} is off while you answer another bot: write in your reply what you need and from whom, and the bot that asked can arrange it.`, true);
      if (name === "find_wink_tool" && catalog) {
        const result = catalog.find(args);
        return textResult(id, result.text, result.isError);
      }
      if (gateway) {
        const call = catalog.resolve(args);
        if ("error" in call) return textResult(id, call.error, true);
        name = call.name;
        args = call.arguments as Json;
      }
      if (!TOOLS_ENABLED || !TOOLS.some((t) => t.name === name)) return rpcErr(id, -32602, `Unknown tool: ${name}`);
      if (!peerAllows(name)) return textResult(id, `${name} is unavailable in peer turns.`, true);
      if (!listedTool(role, name, READ_ONLY)) return textResult(id, READ_ONLY ? readOnlyRefusal(name) : `Unknown tool: ${name}`, true);
      const live = name === VERIFY_SITE_TOOL.name || name === "post_to_group" ? new AbortController() : null;
      if (live) liveCalls.set(id, live);
      const deadline = live && name === VERIFY_SITE_TOOL.name ? setTimeout(() => live.abort("deadline"), VERIFY_LIMITS.toolMs) : undefined;
      try {
        const { text, isError } = await callTool(name, args, id, live?.signal);
        if (gateway) ok(id, { content: [{ type: "text", text }], isError: isError ?? false, _meta: { winkTool: name } });
        else textResult(id, text, isError);
      } catch (e) {
        // A cancelled request gets no response (MCP cancellation).
        if (live?.signal.reason === "cancelled") return;
        textResult(id, live?.signal.reason === "deadline" ? `Live Verify gave no result within ${VERIFY_LIMITS.toolMs / 1000} s.` : (e as Error).message, true);
      } finally {
        clearTimeout(deadline);
        if (live) liveCalls.delete(id);
      }
      return;
    }
    default:
      if (id !== undefined) rpcErr(id, -32601, `Method not found: ${method}`);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line) => {
    const t = line.trim();
    if (!t) return;
    let msg: Json;
    try {
      msg = JSON.parse(t) as Json;
    } catch {
      return;
    }
    void handle(msg).catch((e) => {
      if (msg.id !== undefined) rpcErr(msg.id, -32603, (e as Error).message);
    });
  });
  rl.on("close", () => {
    for (const call of liveCalls.values()) call.abort("cancelled");
    process.exit(0);
  });
}
