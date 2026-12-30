// What Wink marks on a saved line by itself, told apart from what a person or a bot said or did.
import type { Message } from "./store.ts";

type Mark = "where it stands" | "how it reached the bot" | "how its turn went" | "how it is drawn" | "what the model is told";

/** Every field of a saved line. A new one is a type error here until it says whether it is somebody's words or work, or a mark Wink sets by itself. */
const FIELDS = {
  id: "words or work",
  role: "words or work",
  kind: "words or work",
  text: "words or work",
  pasted: "words or work",
  at: "words or work",
  from: "words or work",
  author: "words or work",
  guest: "words or work",
  origin: "words or work",
  posted: "words or work",
  takenHome: "words or work",
  replyToId: "words or work",
  repliedTo: "words or work",
  mentionIds: "words or work",
  peerPicks: "words or work",
  responderIds: "words or work",
  askedBy: "words or work",
  askedIds: "words or work",
  joinedAsk: "words or work",
  noteType: "words or work",
  workerSessionId: "words or work",
  workerScript: "words or work",
  helperId: "words or work",
  recorded: "words or work",
  verify: "words or work",
  vote: "words or work",
  verdict: "words or work",
  shown: "words or work",
  reactions: "words or work",

  // a person's Stop, a line taken back and a file removed show only here
  stopped: "words or work",
  takenBack: "words or work",
  askEnd: "words or work",
  askWhy: "words or work",
  image: "words or work",
  roomFiles: "words or work",
  roomCopies: "words or work",

  // Wink closes or settles these too, but a person's answer or a bot's step looks the same from outside
  card: "words or work",
  connector: "words or work",
  secret: "words or work",
  workerPermission: "words or work",
  tool: "words or work",
  routineRun: "words or work",
  call: "words or work",
  council: "words or work",

  parentId: "where it stands",
  // "" is written by the PC that saves the line
  answersCard: "where it stands",
  actedAt: "where it stands",
  waited: "where it stands",
  sendSeq: "where it stands",
  sentAfterId: "where it stands",
  roomEntryId: "where it stands",
  roomParts: "where it stands",

  sendId: "how it reached the bot",
  queued: "how it reached the bot",
  queueId: "how it reached the bot",
  steered: "how it reached the bot",
  steerRead: "how it reached the bot",
  takenBy: "how it reached the bot",
  toVisitor: "how it reached the bot",
  quick: "how it reached the bot",
  mailbox: "how it reached the bot",
  queuedReport: "how it reached the bot",
  knownReport: "how it reached the bot",
  snagIds: "how it reached the bot",
  reportIds: "how it reached the bot",
  roomWorker: "how it reached the bot",
  // the letter itself is the text
  comm: "how it reached the bot",

  turnStart: "how its turn went",
  turnModel: "how its turn went",
  engine: "how its turn went",
  turnLineId: "how its turn went",
  guestJob: "how its turn went",
  replyTurnId: "how its turn went",
  roomReplyId: "how its turn went",
  replySource: "how its turn went",
  lastWords: "how its turn went",
  beforeLine: "how its turn went",
  turnEnd: "how its turn went",
  // a helper's report is a line of its own
  workerActivity: "how its turn went",
  workerPermissionSettled: "how its turn went",

  summarized: "how it is drawn",
  restated: "how it is drawn",
  quiet: "how it is drawn",
  importOffer: "how it is drawn",
  pictures: "how it is drawn",
  roomLinks: "how it is drawn",
  hasImage: "how it is drawn",
  // a screen's older frames are dropped
  png: "how it is drawn",
  mime: "how it is drawn",

  compaction: "what the model is told",
  roomEcho: "what the model is told",
  doneBefore: "what the model is told",
} satisfies { [Field in keyof Required<Message>]: "words or work" | Mark };

const marks = new Set(Object.entries(FIELDS).flatMap(([field, whose]) => (whose === "words or work" ? [] : [field])));

/** What a person or a bot said or did on a line. */
export const wordsOrWork = (row: Message) => Object.fromEntries(Object.entries(row).filter(([field]) => !marks.has(field)));

/** A line nobody wrote: a note saved to memory, a night's tidy, a chat made shorter for the model. */
export const addedByWink = ({ kind, tool }: Message) => kind === "compaction" || tool?.memoryBotId !== undefined;
