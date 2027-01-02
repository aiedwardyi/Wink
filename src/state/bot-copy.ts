import type { BotUpdatePatch } from "./bot-patch-queue";
import { shownModelSelection } from "./store-transforms";
import type { Bot } from "./store-types";

type LeftOut = "who it is and its chat" | "of the moment" | "its own folder" | "its place in the list" | "a permission for it alone";

/** Every field of a bot. A new one is a type error here until it says whether a copy takes it along. */
const COPY = {
  name: "copied",
  title: "copied",
  description: "copied",
  notifications: "copied",
  color: "copied",
  mascotExpression: "copied",
  mascotStyle: "copied",
  avatarUrl: "copied",
  avatarCrop: "copied",
  modelSelection: "copied",
  leanStartup: "copied",
  computer: "copied",
  cloudBackend: "copied",
  autoStartVps: "copied",
  autoApprove: "copied",
  approvePeerComms: "copied",
  memoryNotes: "copied",
  composio: "copied",
  shareTerminalWithChat: "copied",
  speakReplies: "copied",
  voice: "copied",
  call: "copied",

  id: "who it is and its chat",
  threadId: "who it is and its chat",
  tasks: "who it is and its chat",
  createdAt: "who it is and its chat",
  messages: "who it is and its chat",
  hasMore: "who it is and its chat",
  pageHead: "who it is and its chat",
  pageLines: "who it is and its chat",
  activeLeafId: "who it is and its chat",
  pinnedMessageId: "who it is and its chat",
  earlierRequests: "who it is and its chat",
  workerPermissions: "who it is and its chat",
  workerStatusLater: "who it is and its chat",

  unread: "of the moment",
  readAt: "of the moment",
  unreadFromId: "of the moment",
  unreadAfterId: "of the moment",
  readThrough: "of the moment",
  earlierReplies: "of the moment",
  busy: "of the moment",
  workingThreadId: "of the moment",
  workingSince: "of the moment",
  dispatchKey: "of the moment",
  activity: "of the moment",
  pendingModelSelection: "of the moment",
  modelTaken: "of the moment",
  keepGoing: "of the moment",

  cwd: "its own folder",
  workspaceDir: "its own folder",
  rememberedProjectCwd: "its own folder",
  projectNotes: "its own folder",

  pinned: "its place in the list",
  hidden: "its place in the list",
  section: "its place in the list",
  chiefOfStaff: "its place in the list",

  alwaysAllow: "a permission for it alone",
  autoReview: "a permission for it alone",
} satisfies { [Field in keyof Required<Bot>]: Field extends keyof BotUpdatePatch ? "copied" | LeftOut : LeftOut };

const copied = new Set(Object.entries(COPY).flatMap(([field, goes]) => (goes === "copied" ? [field] : [])));

/** What a copy of this bot is saved with. */
export const botCopy = (source: Bot): BotUpdatePatch => ({
  ...Object.fromEntries(Object.entries(source).filter(([field]) => copied.has(field))),
  name: `${source.name} copy`,
  modelSelection: shownModelSelection(source),
  // unset means ask first, but a new bot starts on Auto; Auto on this PC needs its own confirmed warning
  autoApprove: source.autoApprove === true && source.computer !== "local",
});
