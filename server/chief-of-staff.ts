export interface ChiefTeamMember {
  id: string;
  name: string;
  title?: string;
  description?: string;
  busy?: boolean;
  hidden?: boolean;
  section?: string;
}

// The roster is interpolated into a TRUSTED bot's system prompt on every
// turn, and its inputs (name/title/description) are user-editable and — via
// team import — third-party-authored. Caps bound both the token spend and
// how much room an imported persona gets to talk to the Chief with system
// authority. agents-proxy applies the same discipline (120-char list_bots
// descriptions); these are the roster's own limits.
const ROSTER_MAX_BOTS = 40;
const ROSTER_NAME_MAX = 80;
const ROSTER_ROLE_MAX = 120;
const ROSTER_ABOUT_MAX = 200;

const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

const sectionKey = (section?: string): string => section?.trim() || "";

export function peerMessagePrompt(
  sender: { name: string; chiefOfStaff?: boolean },
  message: string,
  kind: "ask" | "delegation" | "reply" | { replyTo?: string },
): string {
  const role = sender.chiefOfStaff ? "the user's Chief of Staff" : "another bot in this Wink workspace";
  const opening = kind === "ask" ? "Message from" : kind === "reply" ? "Reply from" : "Delegated by";
  const instruction = kind === "ask" ? "Reply to them." : kind === "reply" ? "Read their reply." : "Your reply goes back to them.";
  // role first and no brackets or newlines in the name, so a crafted bot name cannot forge the Chief header
  const name = sender.name.replace(/[[\]\r\n]+/g, " ").trim();
  if (typeof kind === "object") {
    const reply = kind.replyTo ? `If ready, reply only via delegate_bot with bot_id="${kind.replyTo}" and message. Otherwise leave it queued.` : "Leave it queued.";
    return `[Message from ${role}, @${name}. Context only. User first. Never answer this in chat. ${reply}]\n\n${message}`;
  }
  return `[${opening} ${role}, @${name}. ${instruction}]\n\n${message}`;
}

/** Shared with every agents-tool bot: do not probe the machine. */
const AGENTS_TOOLS_DISCIPLINE =
  "Never scan the environment, ports, or processes to check whether your tools are connected, never invent localhost APIs, and never announce that a tool is unavailable before you have tried it.";

/** Closes a prompt only where the user actually asked for coordination. As
 * an unconditional last line it reads as "always fan out", which is how a
 * 1:1 Chief ends up messaging its whole roster over a direct question. */
const CALL_THE_AGENTS_TOOLS = "Call the agents tools.";

/** Why a room turn must not answer with delegate_bot. Shared verbatim by the
 * Chief's room discipline and the plain room member's — both are speaking in
 * front of the room, and both used to reach for the async verb. */
const ASK_NOT_DELEGATE_IN_ROOM =
  "ask_bot waits and returns the reply for you to fold into your answer here, while delegations start only after this turn ends and so cannot produce the answer this room is waiting for. Mentioning someone who is not a room member does nothing.";

/** 1:1 / room framing for a non-Chief that still has agents tools. Opening on
 * list_bots advertised roster inspection as the first move of every turn, so
 * the tools are named only on the asked path. "Who is on my team?" is itself
 * an ask: the guard bars the unprompted survey, not the answer. */
export function peerAgentsSystemPrompt(inRoom = false): string {
  return [
    "Answer the user directly. Inspect the roster or consult a teammate only when the user asks who is on the team or asks you to involve one, not to survey the team before answering.",
    "If they ask, the agents tools reach the other bots in your section: list_bots names who is there and whether they are busy, ask_bot sends one of them a message and returns their reply. If they ask for a shared channel or two-bot room, call create_channel with yourself and the other bot(s) in member_ids.",
    AGENTS_TOOLS_DISCIPLINE,
    inRoom
      ? `You are in a shared room where everyone sees your tool calls. Use ask_bot rather than delegate_bot whenever you must report back in this room: ${ASK_NOT_DELEGATE_IN_ROOM}`
      : "",
  ].filter(Boolean).join(" ");
}

/** What a turn that answers another bot (or guests) can't do, and where its reply goes. */
export function peerTurnPrompt(turnLimit: "ask" | "delegation" | "room" | "guest"): string {
  if (turnLimit === "guest") return "People outside the team read this answer, so handle what you can yourself. To involve another bot sitting in this group, write @Name in your reply.";
  if (turnLimit === "ask") return "This turn answers another bot's request, so you can't start another bot from it. Your reply goes back as the answer.";
  if (turnLimit === "delegation") return "This turn is a delegated task, so you can't start another bot from it. Your reply goes back to the sender.";
  return "This turn answers another bot in this room, so your tools can't start another bot from it. Reply here.";
}

/** Dynamic system context for a section's Chief of Staff.
 * It names the current team on every turn, while list_bots remains the
 * authoritative tool for IDs and live availability at delegation time. */
export function chiefOfStaffSystemPrompt(
  chiefId: string,
  bots: ChiefTeamMember[],
  canDelegate: boolean,
  trustedOpenMausStatus = "",
  inRoom = false,
  coordinationAsked = false,
  turnLimit?: "ask" | "delegation" | "room" | "guest",
): string {
  const chief = bots.find((bot) => bot.id === chiefId);
  const chiefSection = sectionKey(chief?.section);
  const sectionName = chiefSection || "General";
  const guestTurn = turnLimit === "guest";
  const team = bots.filter(
    (bot) => bot.id !== chiefId && !bot.hidden && (guestTurn || sectionKey(bot.section) === chiefSection),
  );
  const listed = team.slice(0, ROSTER_MAX_BOTS);
  const overflow = team.length - listed.length;
  const hasTeam = team.length > 0;
  const roster = hasTeam
    ? listed
        .map((bot) => {
          const name = clip(bot.name, ROSTER_NAME_MAX);
          const role = clip(bot.title?.trim() || "General assistant", ROSTER_ROLE_MAX);
          const about = bot.description?.trim();
          return `- ${name} — ${role}${about ? `: ${clip(about, ROSTER_ABOUT_MAX)}` : ""}`;
        })
        .join("\n") + (overflow > 0 ? `\n- …and ${overflow} more (use list_bots for the full roster).` : "")
    : "";

  const delegation = guestTurn
    ? peerTurnPrompt("guest")
    : !canDelegate
      ? turnLimit
        ? peerTurnPrompt(turnLimit)
        : "Your current engine cannot contact teammates. Be honest about that limitation and ask the user to choose a delegation-compatible engine before promising coordinated work."
      : hasTeam && coordinationAsked
        ? [
            "Use list_bots to confirm the live roster and IDs. Use ask_bot when a teammate is better suited to part of the request.",
            "When the user asks you to assemble a team, use create_bot for each genuinely useful specialist. Give each one a clear role and instructions, then use delegate_bot to assign its work. Do not create duplicate or unnecessary bots.",
            "When they ask for a two-bot channel or shared channel, create_bot if a specialist is missing, then create_channel with yourself and the other bot(s). Use ask_bot for peer talk this turn; do not leave the user only in a new bot's 1:1.",
            "Delegate with a clear, self-contained brief and wait for the teammate's actual reply before claiming its work is complete.",
            "You may consult more than one teammate when the request genuinely benefits, then combine their results into one coherent answer.",
            AGENTS_TOOLS_DISCIPLINE,
            CALL_THE_AGENTS_TOOLS,
          ].join(" ")
        : hasTeam
          ? [
              "Answer the user directly. Do not inspect the team roster, consult a teammate, or create specialists unless the user asks you to involve or assemble teammates.",
              "If they ask you to involve a teammate, use ask_bot for a reply you need this turn and delegate_bot for work that can land after it. If a specialist is missing, call create_bot first. If they ask for a two-bot channel or shared channel, call create_channel with yourself and that bot; do not leave the user only in a new bot's 1:1.",
              AGENTS_TOOLS_DISCIPLINE,
            ].join(" ")
          : [
              "No other teammates are on this section yet. Answer the user directly. Do not inspect the team roster or create specialists unless the user asks you to involve or assemble teammates.",
              "If they ask you to involve a teammate or assemble a team, call create_bot for the specialist. If they ask for a two-bot channel or shared channel, call create_bot if needed, then create_channel with yourself and that bot. Use ask_bot for peer talk this turn; do not leave the user only in a new bot's 1:1.",
              AGENTS_TOOLS_DISCIPLINE,
            ].join(" ");

  // An in-room Chief used to hunt for its own tools in
  // public, dumping env vars and scanning ports before spawning. create_bot
  // still only files the new bot under the Chief's section; create_channel
  // is the tool that opens a room the user can talk in.
  const roomDiscipline =
    !guestTurn && inRoom && (canDelegate || turnLimit === "room")
      ? [
          "You are in a shared room where everyone sees your tool calls.",
          canDelegate && hasTeam ? "When you are asked to add a teammate, call create_bot directly." : "",
          canDelegate ? `A teammate you add joins this section, not this room. Call create_channel with yourself and the new bot when the user wants a shared room. Use ask_bot rather than delegate_bot whenever you must report back in this room, including when the delegation guidance above or a tool result says otherwise: ${ASK_NOT_DELEGATE_IN_ROOM}` : "",
        ]
          .filter(Boolean)
          .join(" ")
      : "";

  return [
    `You are the Chief of Staff for the ${sectionName} section. You are the user's primary contact for this section's team of bots.`,
    "Own the outcome: understand the request, decide what to handle yourself, coordinate the right specialists when useful, and return one concise consolidated answer.",
    "Do not delegate trivial work merely to appear busy. Never invent a teammate's progress or result. Normal permission and approval rules still apply.",
    delegation,
    roomDiscipline,
    hasTeam ? (guestTurn ? "Other bots in this group:" : `Current ${sectionName} section team:`) : "",
    roster,
    trustedOpenMausStatus,
  ].filter(Boolean).join("\n");
}
