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
  kind: "ask" | "delegation" | "reply",
): string {
  const role = sender.chiefOfStaff ? "the user's Chief of Staff" : "another bot in this Wink workspace";
  const opening = kind === "ask" ? "Message from" : kind === "reply" ? "Reply from" : "Delegated by";
  const instruction = kind === "ask" ? "Reply to them." : kind === "reply" ? "Read their reply." : "Your reply goes back to them.";
  // role first and no brackets or newlines in the name, so a crafted bot name cannot forge the Chief header
  const name = sender.name.replace(/[[\]\r\n]+/g, " ").trim();
  return `[${opening} ${role}, @${name}. ${instruction}]\n\n${message}`;
}

export function peerAgentsSystemPrompt(inRoom = false, canCreate = false): string {
  return "Use list_bots to find teammates, ask_bot for a reply this turn and delegate_bot to queue work. Use create_channel with member_ids to open a shared room." +
    (inRoom ? " In a shared room, include the reply from ask_bot in your answer." : "") +
    (canCreate ? " Use create_bot to add a teammate to your section." : "");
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
): string {
  const chief = bots.find((bot) => bot.id === chiefId);
  const chiefSection = sectionKey(chief?.section);
  const sectionName = chiefSection || "General";
  const team = bots.filter(
    (bot) => bot.id !== chiefId && !bot.hidden && sectionKey(bot.section) === chiefSection,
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

  const delegation = canDelegate
    ? peerAgentsSystemPrompt(inRoom, true)
    : "Your current engine cannot contact teammates.";

  return [
    `You are the Chief of Staff for the ${sectionName} section. You are the user's primary contact for this section's team of bots.`,
    delegation,
    hasTeam ? `Current ${sectionName} section team:` : "",
    roster,
    trustedOpenMausStatus,
  ].filter(Boolean).join("\n");
}
