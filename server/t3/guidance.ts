import { sectionPeers } from "../../shared/chat-mentions.ts";
import { savedKeysPrompt } from "../../shared/credential-request.ts";
import { reactionSystemGuidance, reactionToolGuidance } from "../../shared/reactions.ts";
import { chiefOfStaffSystemPrompt, peerAgentsSystemPrompt } from "../chief-of-staff.ts";
import type { AppConfig } from "../config.ts";
import type { SendTurnInput } from "../contracts.ts";
import { slimStaticText } from "../drivers/tool-catalog.ts";
import { accessRules, FREE_ACCESS } from "../drivers/turn-access.ts";
import { harnessPlaybookPrompt } from "../harness-playbook.ts";
import { openMausStatusSystemPrompt } from "../openmaus-status-capsule.ts";
import { wakesOnThumbsDown } from "../reaction-wake.ts";
import { renderSkillInstructions } from "../skill-library.ts";
import type { BotRecord } from "../store.ts";

interface Guidance {
  bot: BotRecord;
  bots: BotRecord[];
  threadId: string;
  excluded: ReadonlySet<string>;
  cfg: AppConfig;
  driverKind: string;
  peer: boolean;
  integrations: NonNullable<SendTurnInput["integrations"]>;
  workspace: string;
  project: string;
  credentials: string;
  routines: string;
  taskState: string;
  pictures: string;
  reply: string;
  defaults: string;
  agentic: string;
  about: string;
  memory: string;
}

export function chatGuidance(input: Guidance): string {
  const { bot, bots, threadId, integrations, peer } = input;
  const canCreate = bot.autoApprove && !input.excluded.has(threadId);
  const team = !peer && !canCreate && !sectionPeers(bots, bot).length ? ""
    : !peer && bot.chiefOfStaff ? chiefOfStaffSystemPrompt(bot.id, bots, true, openMausStatusSystemPrompt())
    : peerAgentsSystemPrompt(false, canCreate);
  return " " + reactionSystemGuidance(wakesOnThumbsDown(bot, threadId, input.excluded)) +
    input.project +
    (team ? " " + team : "") +
    (peer ? "" : " " + input.credentials + savedKeysPrompt(input.cfg) +
      " " + input.routines + " For a one-off later step in this chat, call wake_me instead of a terminal countdown.") +
    " " + input.taskState +
    (peer ? "" : " " + reactionToolGuidance() + " " + slimStaticText(input.pictures, input.driverKind)) +
    input.reply + input.defaults +
    accessRules(bot.autoApprove ? FREE_ACCESS : { edits: "ask", commands: "ask" }, integrations) +
    input.agentic + input.about + input.memory +
    renderSkillInstructions([], { workspace: input.workspace }) +
    harnessPlaybookPrompt(Boolean(integrations.terminal));
}
