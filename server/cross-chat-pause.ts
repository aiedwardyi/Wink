// Carries an owner's pause instruction between private 1:1 and group chats
// using a shared monotonic arrival order so stale waiting or live turns hear
// it without ever copying private 1:1 text into a group.
import { isOrder } from "./quick-route.ts";
import { redactRoomMemory } from "./redact.ts";
import { inertMentions } from "./replies.ts";

export type ChatSide = "private" | "group";

export interface CrossChatPause {
  seq: number;
  fromThreadId: string;
  source: ChatSide;
  /** Group name, kept only when source === "group" (never from private 1:1). */
  groupName?: string;
  /** Clipped owner wording, kept only when source === "group" (never from private 1:1). */
  text?: string;
}

interface LiveTurnEntry {
  botId: string;
  slot: string;
  target: ChatSide;
  token: number;
  order: number;
  deliveredSeq: number;
}

interface LiveSteerClaim {
  token: number;
  seq: number;
  prevSeq: number;
  note: string;
}

const MAX_PAUSE_CHARS = 280;
const MAX_NOTE_CHARS = 200;
const MAX_ORDERS = 2_048;

const SENTENCE = /(?<=[.!?])\s+|\n+/;
const LEADING_MENTIONS = /^(?:@(?:"[^"\n]+"|[^\s,:;!?~]+)[\s,:;—–-]*)+/;
const LEAD_FILLER =
  /^(?:(?:ok|okay|k|kk|yeah|yea|ya|alright|got it|thanks|thx|hey|hi|yo|actually|sorry|please|pls|plz|no|nope|nah|음|어|아|지금|근데|그런데|그럼|아니|아냐|아뇨|일단|제발|바로|당장|빨리|얼른|그냥|전부|모두|다)(?=$|[\s,.!:;~—–-])[\s,.!:;~—–-]*)+/i;
const POLITE_LEAD = /^(?:(?:can|could|would|will)\s+(?:you|u|ya)(?:\s+(?:please|pls|plz|just))?\s+|please\s+)/i;
const KEEP_GOING_NEG = /^(?:do(?:n'?t| not)\s+(?:pause|stop|hold|wait|cancel|abort)\b|(?:멈추|중단하|보류하|취소하|기다리)\s*지\s*(?:마|말))/i;
const STRONG_PAUSE =
  /^(?:pause\b|stop(?=$|[,.!;~—–?])|stop\s+(?:everything|all|now|right now|working|work|this|that|it|here|for now|for a (?:bit|sec|second|min|minute|moment)|please|until|the|running|doing|proceeding|deploying|sending|and\s+(?:wait|pause|hold|do nothing))\b|hold\s+(?:off|everything|all|work|that|it)\b|stand\s+(?:by|down)\b|abort\b|cancel(?=$|[,.!;~—–?])|cancel\s+(?:that|it|this|everything|all|the)\b|do\s+nothing\b|do(?:n'?t| not)\s+(?:do\s+anything|do\s+that|do\s+it|run|execute|proceed|continue|start|go(?:\s+(?:on|ahead))?|act|touch|send|push|merge|deploy|ship)\b|(?:아무것도\s*하\s*지\s*마|(?:진행|실행|계속|시작|처리|작동)\s*하\s*지\s*마|하\s*지\s*마))/i;
const KO_WORD = String.raw`(?:(?:그만(?!큼)|중단|일시\s*정지|보류|취소)\s*)+`;
// A Korean stop word asks for a stop unless what follows only speaks of one: "취소하면", "취소된 예약", "취소 버튼".
const KO_COMMAND = new RegExp(
  String.raw`^(?:멈[추춰]|그만\s*[두둬]|${KO_WORD}[을를로]?\s*(?:(?:좀|다|빨리|바로|지금|당장|그냥|일단|전부|모두|처리|잠[깐시]만?)\s*)*(?:하(?![루단위])|해(?![제결외당])|혀|시[키켜]|할(?:[게께래]|\s*수\s*있을까)|합[시니]다|했(?:으면|음)\s*[좋해하합싶][가-힣]*|부탁|요청\s*(?:드(?:립니다|려|릴게)|합니다|해요)|가능(?:할까|하실까|해)|pl(?:ease|s|z)|[,.!~;ㄱ-ㅣ])|그만\s*(?:좀\s*)?[가-힣]+(?:줘|세요|도\s*(?:돼|됩니다)))`,
);
const KO_ABOUT =
  /^(?:시?면(?!\s*(?:(?:좋|고맙|감사하)겠|안\s*(?:될까|(?:돼|되나)요?\s*\?)|(?:돼|됩|될|되[지죠요])(?!요?\s*\?)))|시?는(?!\s*(?:게\s*[좋낫나]|(?:걸|쪽으|방향으)로\s*[하할해부]))|시?려(?![고구](?:요?\s*(?:$|[.!~])|\s*합니다))|시겠|겠(?:다는|냐)|기(?!를?\s*(?:바[라랍람]|부탁)|로\s*[하해])|[던더다질니신네거든냐나]|게(?!요)|지(?=\s*[마말않만못])|고\s*(?:싶(?:은|어하|다[는고])|나[서면])|[라자](?:는|고(?!요|\s*했)\s*(?=[가-힣]))|자마자|서|도(?!록|\s*(?:돼|됩|될|되[지죠요])(?!요?\s*\?))|야\s*(?:할(?!\s*[것거]\s*같)|[하되][는나]|만)|(?:고\s*|\s*)있(?!어(?:줘|봐|라)?(?![가-힣]|\s*\?))|\s*(?:[둔본준진](?=\s|거)|[뒀놨봤졌]|(?:줬|주셨)(?!(?:으면|음)(?:\s*(?:[좋해하합싶]|고맙|감사)|요|[.…~]|$))|주(?:는|신(?!\s*(?:다음|뒤|후)에?\s*(?:기다|대기)))|버[렸린]|줘서|달라(?:는|던|고(?!\s*했|요?\s*(?:$|[.!~])))))/;
const KO_BARE = new RegExp(String.raw`^${KO_WORD}(?:(?:[요여염용야함임이좀]|입니다)+(?![가-힣]))?(?![\w가-힣/·:'"’”(-])`);
const KO_THING = new RegExp(
  String.raw`^${KO_WORD}(?:버튼|아이콘|단축키|키|탭|칸|창|화면|메뉴|팝업|표시|상태|문구|메시지|메일|문자|알림|안내|공지|건(?!드)|목록|내역|사유|요청|신청|기능|함수|수수료|해제|중(?!요)|안\s|못\s|없이|말고|풀)|^그만\s+(?:좀\s+)?[가-힣]+(?:[고기게면는]|\s달라는)\s|\?\s*$`,
);
const KO_LATER = /기다려|대기|멈[추춰]|안\s*해(?:줘)?도|내일|이따|나중|다음(?:에|\s*주)/;
// "pause button", "abort signal" and "stop the timer when I click" speak of a stop too
const EN_ABOUT =
  /^(?:(?:pause|abort)(?:\(|\s+(?:button|icon|key|menu|screen|state|signal|message|controller|mode|error|text|code|option|dialog|label|feature|function|between|or|is|isn'?t|was|does|doesn'?t|should|needs?|keeps?|works?)\b)|(?:stop|pause|cancel|abort)(?:\s+[\w'-]+){1,4}\s+(?:when(?:ever)?|if)\s+(?!(?:you|u|it|its|this|that|possible|needed|ready|done|not|still)\b))/i;
const SOFT_WAIT = /^(?:wait|hold\s+(?:on|up)|잠깐(?:만)?|잠시만?|기다려)(?:요|줘|주세요)?(?=$|[\s,.!:;~—–?])/i;
const WAIT_TAIL = /^(?:up\b|for\s+(?:me|my|us)\b|until\b|a\s+(?:sec|second|min|minute|moment|bit)\b|right\s+there\b|please\b)/i;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
const stripLead = (text: string) => text.trim().replace(LEADING_MENTIONS, "").replace(LEAD_FILLER, "").trim();

function koreanStop(text: string): boolean {
  const command = KO_COMMAND.exec(text);
  if (command) return !KO_ABOUT.test(text.slice(command[0].length));
  const bare = KO_BARE.exec(text);
  if (!bare || KO_THING.test(text)) return false;
  const rest = text.slice(bare[0].length);
  return !isOrder(rest) || KO_LATER.test(rest);
}

function matchesPauseClause(clause: string): boolean {
  const cleaned = stripLead(clause);
  if (!cleaned || KEEP_GOING_NEG.test(cleaned)) return false;
  const unwrapped = cleaned.replace(POLITE_LEAD, "").trim();
  if (!unwrapped || KEEP_GOING_NEG.test(unwrapped)) return false;
  if (EN_ABOUT.test(unwrapped)) return false;
  if (STRONG_PAUSE.test(unwrapped) || koreanStop(unwrapped)) return true;
  const soft = SOFT_WAIT.exec(unwrapped);
  if (!soft) return false;
  const rest = unwrapped.slice(soft[0].length).replace(/^[\s,.!:;~—–?]+/, "").trim();
  return !rest || WAIT_TAIL.test(rest) || matchesPauseClause(rest);
}

/** Immediate pause/stop-work check for short owner messages; `update_task_state(pause_automatic_wakes)` handles arbitrary phrasing structurally. */
export function isPauseInstruction(raw: string): boolean {
  const whole = raw.trim().replace(LEADING_MENTIONS, "").trim();
  if (!whole || whole.length > MAX_PAUSE_CHARS) return false;
  const sentences = whole.split(SENTENCE).map((part) => part.trim()).filter(Boolean);
  let sawPause = false;
  for (const part of sentences) {
    const cleaned = stripLead(part);
    if (!cleaned) continue;
    if (KEEP_GOING_NEG.test(cleaned)) return false;
    if (matchesPauseClause(cleaned)) {
      sawPause = true;
      continue;
    }
    if (isOrder(cleaned)) return false;
  }
  return sawPause;
}

function formatPauseNote(pause: CrossChatPause, target: ChatSide, owner: string): string {
  const safeOwner = inertMentions(redactRoomMemory(owner.trim() || "The owner"));
  if (target === "group") {
    return `[Wink note, automated: after the earlier message, ${safeOwner} paused work in private chat. Hold off on pending steps and do not run the earlier request until ${safeOwner} says to continue.]`;
  }
  const safeGroup = inertMentions(redactRoomMemory(pause.groupName?.trim() || "a group chat"));
  const detail = pause.text ? ` (${JSON.stringify(inertMentions(redactRoomMemory(pause.text)))})` : "";
  return `[Wink note, automated: after the earlier message, ${safeOwner} paused work in ${JSON.stringify(safeGroup)}${detail}. Hold off on pending steps and do not run the earlier request until ${safeOwner} says to continue.]`;
}

/** Tracks message arrival order and cross-chat pauses per bot (memory-only, per server run). */
export function createCrossChatPause() {
  let seq = 0;
  let nextToken = 0;
  const orders = new Map<string, number>();
  const threadOrders = new Map<string, number>();
  const pauses = new Map<string, CrossChatPause>();
  const live = new Map<string, LiveTurnEntry>();

  const botKey = (botId: string, id: string) => `${botId}\0${id}`;
  const rememberOrder = (botId: string, ref: string | undefined, order: number) => {
    if (!ref) return;
    const key = botKey(botId, ref);
    orders.delete(key);
    orders.set(key, order);
    if (orders.size > MAX_ORDERS) {
      const oldest = orders.keys().next().value;
      if (oldest !== undefined) orders.delete(oldest);
    }
  };

  const nextOrder = () => (seq += 1);

  const recordOrder = (botId: string, refs: ReadonlyArray<string | undefined>, order = nextOrder()): number => {
    if (order > seq) seq = order;
    for (const ref of refs) rememberOrder(botId, ref, order);
    return order;
  };

  const recordPause = (
    botId: string,
    input: { seq?: number; fromThreadId: string; source: ChatSide; groupName?: string; text?: string },
  ): CrossChatPause | null => {
    const at = input.seq ?? threadOrders.get(botKey(botId, input.fromThreadId)) ?? nextOrder();
    if (at > seq) seq = at;
    const key = botKey(botId, input.source);
    const existing = pauses.get(key);
    if (existing && existing.seq >= at) return null;
    const flat = input.source === "group" && input.text ? input.text.trim().replace(/\s+/g, " ") : "";
    const pause: CrossChatPause = input.source === "private"
      ? { seq: at, fromThreadId: input.fromThreadId, source: "private" }
      : {
          seq: at,
          fromThreadId: input.fromThreadId,
          source: "group",
          ...(input.groupName ? { groupName: input.groupName } : {}),
          ...(flat ? { text: clip(flat, MAX_NOTE_CHARS) } : {}),
        };
    pauses.set(key, pause);
    return pause;
  };

  const noteOwnerMessage = (input: {
    botId: string;
    threadId: string;
    source: ChatSide;
    text: string;
    order?: number;
    refs?: ReadonlyArray<string | undefined>;
    groupName?: string;
    steeredSlot?: string;
  }): { order: number; pause: CrossChatPause | null } => {
    const order = input.order ?? nextOrder();
    if (order > seq) seq = order;
    for (const ref of input.refs ?? []) rememberOrder(input.botId, ref, order);
    const tKey = botKey(input.botId, input.threadId);
    if (order > (threadOrders.get(tKey) ?? 0)) threadOrders.set(tKey, order);
    if (input.steeredSlot) {
      const entry = live.get(botKey(input.botId, input.steeredSlot));
      if (entry && order > entry.order) entry.order = order;
    }
    const pause = isPauseInstruction(input.text)
      ? recordPause(input.botId, { seq: order, fromThreadId: input.threadId, source: input.source, groupName: input.groupName, text: input.text })
      : null;
    return { order, pause };
  };

  const orderOf = (botId: string, ...refs: ReadonlyArray<string | undefined>): number | undefined => {
    let latest: number | undefined;
    for (const ref of refs) {
      if (!ref) continue;
      const found = orders.get(botKey(botId, ref));
      if (found !== undefined && (latest === undefined || found > latest)) latest = found;
    }
    return latest;
  };

  const pauseFor = (botId: string, threadId: string, target: ChatSide, messageOrder: number | undefined): CrossChatPause | null => {
    if (messageOrder === undefined) return null;
    const from: ChatSide = target === "private" ? "group" : "private";
    const pause = pauses.get(botKey(botId, from));
    if (!pause || pause.fromThreadId === threadId || pause.seq <= messageOrder) return null;
    return pause;
  };

  const noteFor = (
    botId: string,
    threadId: string,
    target: ChatSide,
    messageOrder: number | undefined,
    owner: string,
  ): { seq: number; text: string } | null => {
    const pause = pauseFor(botId, threadId, target, messageOrder);
    return pause ? { seq: pause.seq, text: formatPauseNote(pause, target, owner) } : null;
  };

  const noteTurnDispatched = (botId: string, slot: string, target: ChatSide, order: number, deliveredSeq = 0): void => {
    live.set(botKey(botId, slot), { botId, slot, target, token: (nextToken += 1), order, deliveredSeq });
  };

  const claimSteer = (botId: string, slot: string, pause: CrossChatPause, owner: string): LiveSteerClaim | null => {
    const entry = live.get(botKey(botId, slot));
    if (!entry || entry.target === pause.source || entry.slot === pause.fromThreadId) return null;
    if (entry.order >= pause.seq || entry.deliveredSeq >= pause.seq) return null;
    const prevSeq = entry.deliveredSeq;
    entry.deliveredSeq = pause.seq;
    return { token: entry.token, seq: pause.seq, prevSeq, note: formatPauseNote(pause, entry.target, owner) };
  };

  const releaseSteer = (botId: string, slot: string, token: number, seqValue: number, prevSeq = 0): void => {
    const entry = live.get(botKey(botId, slot));
    if (entry && entry.token === token && entry.deliveredSeq === seqValue) entry.deliveredSeq = prevSeq;
  };

  const endTurn = (slot: string): void => {
    for (const [key, entry] of live) {
      if (entry.slot === slot) live.delete(key);
    }
  };

  const forgetBot = (botId: string): void => {
    const prefix = `${botId}\0`;
    for (const map of [orders, threadOrders, pauses, live]) {
      for (const key of map.keys()) {
        if (key.startsWith(prefix)) map.delete(key);
      }
    }
  };

  const forgetThread = (threadId: string): void => {
    const suffix = `\0${threadId}`;
    for (const key of threadOrders.keys()) {
      if (key.endsWith(suffix)) threadOrders.delete(key);
    }
    endTurn(threadId);
  };

  return {
    nextOrder,
    recordOrder,
    recordPause,
    noteOwnerMessage,
    orderOf,
    pauseFor,
    noteFor,
    noteTurnDispatched,
    claimSteer,
    releaseSteer,
    endTurn,
    forgetBot,
    forgetThread,
  };
}
