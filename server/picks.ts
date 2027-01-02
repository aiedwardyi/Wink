// The user's picks, one timeline per bot in memory/decisions.md: plain markdown, oldest first.
import { createHash } from "node:crypto";
import { entryTime, pickStamp } from "../shared/timeline-time.ts";
import { saveQuestion, saveReport } from "./pick-results.ts";
import type { Message } from "./store.ts";
import { holdSources, sharedSources, type PickBinding } from "./pick-sources.ts";
import { skipped, withNouns, withoutParticle, words } from "./recall-row.ts";

export const PICKS_FILE = "decisions.md";
/** Estimated tokens of the current-picks block in a voice call's brief, header included; the chat prompt shows every lasting pick. */
export const PICKS_PROMPT_TOKENS = 300;
/** The open goals' own budget, so a goal never falls into the picks' "+N more". */
export const GOALS_PROMPT_TOKENS = 400;
/** Longest goal pin_goal takes; a longer spec belongs in a memory/ side file. */
export const GOAL_MAX = 4_000;
// Claude's tokenizer measured 2.6 chars per token on path-heavy English; other scripts run near one token per char
const CHARS_PER_TOKEN = 2.6;
export const KEY_MAX = 60;
// the longest paragraph the note-taker reads, so an accepted answer lands whole
export const PICKED_MAX = 400;
// a goal shown in words gets at least this much; past that many goals, the oldest are listed by name
const GOAL_TOKENS_MIN = 16;
const SAID_MAX = PICKED_MAX;
const TWEAKS_SHOWN = 3;
const TWEAK_SHOWN_MAX = 80;
const KEYS_LISTED = 40;
const KEYS_DETAILED = 10;
const CAPTION_MAX = 80;

const TITLE = "# Decision timeline";
const INTRO =
  "The user's picks in their own words, oldest first. Auto Notes writes this file from the chat; bots read it and never edit it. A newer pick on the same question replaces the old one, which stays here struck out with a pointer to the newer pick. A tweak adds to the pick it changes. Only current picks load into the bot's prompt.";
const LEGACY = "## Older picks, before the timeline (no words kept)";
const HEADER = `Current picks, newest first: the user's own, each beating older notes unless they changed it since. Build from a pick's picture plus its tweaks, never a new option. History: memory/${PICKS_FILE} (Auto Notes writes it; never edit).`;
const GOALS_HEADER = "Open goals the user set, in their words: build toward each until they finish or drop it, then call pin_goal with done.";
const GOALS_CUT = `A goal ending in "..." is cut here; its whole text is in memory/${PICKS_FILE}.`;
const DONE = "Done";
const ID = String.raw`\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}(?::\d{2}\.\d{3})?)?(?: \(\d+\))?`;
const ENTRY = new RegExp(String.raw`^## (${ID}) \| (.+?) \| (?:current|replaced by (${ID}))\s*$`);
export const startsEntry = (line: string) => ENTRY.test(line);
const TWEAK = new RegExp(String.raw`^- Tweak (${ID}): "(.*)"\s*$`);
const FIELD = /^- (Picked|Kind|Done|Picture|Over|Over pictures|Said|Files|Source|At|Tapped|Typed|Thread|Message|Question|Asked|Binding): ?(.*?)\s*$/;
const SEPARATOR = "; ";
/** An option's letter or number before its words, like "C - Reddit cards". */
export const LABELED = /^(?:option\s+)?([a-z]|\d{1,2})\s*[-.):]\s+/i;
export const PICK_RECOMMENDATION = /\s*\((?:my pick|recommended)\)\s*/i;
export const TALK_CHOICE = /^talk\s+(?:first|more)$/i;
const CAPTIONED = /^(.+?\.(?:png|jpe?g|gif|webp|svg)) \((.*)\)$/i;
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|svg)$/i;

export type Picture = { path: string; caption?: string };
type Tweak = { at: string; said: string };
export type PickEntry = {
  id: string;
  source?: string;
  at?: number;
  key: string;
  replacedBy?: string;
  picked: string;
  /** A standing goal or spec: shown in every prompt in words until a done entry replaces it. */
  kind?: "goal";
  done?: boolean;
  picture?: Picture;
  over: string[];
  overPictures: Picture[];
  said?: string;
  /** Picked by tapping a card; a typed pick on the question always beats it. */
  tapped?: boolean;
  /** A card's own answer in the user's typed words, or a one-time yes typed in chat: kept apart from other questions like a tap, never beaten by one. */
  typed?: boolean;
  files: string[];
  /** The task or room that holds the source messages and links its files. */
  thread?: string;
  messageId?: string;
  questionId?: string;
  /** The card's whole question: the key may be cut. */
  asked?: string;
  binding?: "verified" | "unbound";
  tweaks: Tweak[];
  extra: string[];
};
export type Timeline = { head: string; entries: PickEntry[] };
/** A pick or tweak to land, at the user's message time; `legacy` is an older MEMORY.md decision line it replaces. */
export type PickChange =
  | {
      kind: "pick";
      at: number;
      key: string;
      picked: string;
      said: string;
      over?: string[];
      picture?: Picture;
      overPictures?: Picture[];
      files?: string[];
      thread?: string;
      messageId?: string;
      questionId?: string;
      asked?: string;
      binding?: PickBinding | "unbound";
      tapped?: boolean;
      legacy?: { day: string; line: string };
      /** the note-taker's key for a card answer filed under its card's key: a tweak under it follows the answer */
      noted?: string;
      /** a card answer in the user's typed words, not a press of one of its options: a newer one replaces a typed pick on its card */
      typed?: boolean;
      /** the chat shows another answer to its card just before it, which another PC may still have to file */
      revises?: boolean;
    }
  | { kind: "tweak"; at: number; key: string; said: string }
  | { kind: "goal"; at: number; key: string; goal?: string; done?: boolean };
export type PinnedGoal = { name: string; goal: string };

const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const clip = (text: string, max: number) => {
  const one = flat(text);
  // a cut between an emoji's two halves leaves a broken character
  return one.length > max ? `${one.slice(0, max - 3).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}...` : one;
};
const same = (a: string, b: string) => flat(a).toLowerCase() === flat(b).toLowerCase();
const list = (value: string) => value.split(SEPARATOR).map((part) => part.trim()).filter(Boolean);
const monthDay = (id: string) => id.slice(5, 10);
const pictureOf = (value: string): Picture => {
  const captioned = CAPTIONED.exec(value);
  return captioned ? { path: captioned[1]!, caption: captioned[2]! } : { path: value };
};
// a caption reads back only after an image file name, and never splits a list
const pictureText = ({ path, caption }: Picture) => (caption && IMAGE_FILE.test(path) ? `${path} (${clip(caption, CAPTION_MAX).replace(/;/g, ",")})` : path);

/** One question, however it is cased or spaced. */
export const pickKey = (key: string) => key.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// goals and picks never replace each other, whatever their keys
const slotOf = (entry: { kind?: string; key: string }) => `${entry.kind === "goal" ? "goal" : "pick"}\0${pickKey(entry.key)}`;

// a verified tap's card: its answers replace each other and never another card's, whatever the keys
const cardSlot = ({ thread, questionId }: { thread?: string; questionId?: string }) => `card\0${thread}\0${questionId}`;
const questionOf = (entry: PickEntry) => (entry.binding === "verified" && entry.thread && entry.questionId && entry.questionId !== entry.messageId ? cardSlot(entry) : undefined);
const cardOf = (entry: PickEntry) => (entry.tapped || entry.typed ? questionOf(entry) : undefined);
const apart = (answer: PickEntry, other: PickEntry) => Boolean(cardOf(answer) && questionOf(other) && questionOf(other) !== cardOf(answer));

const ACT = "push|merge|deploy|redeploy|release|publish|close|restart";
const ACT_REST = `${ACT}|it|them|both|all|\\d+|now|today|tonight|as a pr|to its pr|for review|for checks|after review|when green|when it passes`;
// only these words: a look, a name or a rule in the pick keeps it ("Close the gap", "Push the blue one", "Allow my tablets")
const ONCE = new RegExp(`^(?:yes,? )?(?:(?:${ACT})(?:(?:,? (?:and|then) |[ ,+&]+)(?:${ACT_REST}))*|put (?:it|them|both) live|allow (?:(?:this|these|both)(?: (?:one|code|test|files?|edits?|reads?))*|(?:edits?|updates?) to (?:this|these)(?: test)? files?)|sign (?:it )?(?:in|out)(?: now)?)$`);
// these say nothing alone: one-time only when the question asks if they are ready, or for a sign-in
const GO = /^(?:yes,? )?(?:go|done|start(?: (?:it|them))?)(?: now)?$/;
const GO_ASKED = /\b(?:ready|tap go|hands off|sign(?:ed)?[ -]in|logged in)\b/i;
// a question that picks a look, offers a choice or sets a rule holds a decision, whatever the yes to it says
const DECIDES = /\b(?:or|which|instead|always|never|default|whenever|while you|from now on|rule|kinds?|(?:looks?|design|layout|fonts?|colou?rs?|style|theme|logos?|pictures?)(?! fix(?:es)?\b)|version)\b/i;
// a question about a habit or a general case holds a rule: "Close helpers by themselves?", "Once a helper is done, close it?", never "Merge once CI is green?" or "This should fix it. Push it?"
const GENERAL = new RegExp([
  "\\b(?:by (?:itself|themsel(?:f|ves))|on (?:its|their) own|automatic(?:ally)?|auto[- ]?(?:clos|restart|push|merg|deploy|releas|publish|sign)\\w*)\\b",
  "\\b(?:every(?: ?time)?|each (?!(?:of|and|is|was|has|got|with|in|on|passed)\\b)\\w+|any ?time|hourly|daily|nightly|weekly|monthly|(?:mon|tues|wednes|thurs|fri|satur|sun|week)days|weekends)\\b",
  "\\b(?:going forward|all future|in (?:the )?future|without (?:\\w+ ){0,3}(?:asking|word|ok(?:ay)?|approval|permission|reviews?|checks?))\\b",
  "\\b(?:when|once|if|after) (?:an?|any\\w*)\\b",
  // asked of someone else: the words open a clause
  "(?:^|[^\\w\\s]\\s*|\\b(?:and|so|then) )(?:should|may|can) (?!(?:i|we)\\b|\\d)\\w",
  "\\b(?:from|starting|as of) (?:now|today|tonight|this)\\b",
  "자동으로|자동 ?(?:배포|푸시|머지|병합|닫|재시작|출시|게시)|알아서|스스로|저절로|기본으로|묻지 ?(?:않|말)|물어보지|(?:허락|확인|승인|검토|동의) ?없이|매번|매일|매주|매달|마다|항상|언제나|앞으로|부터",
].join("|"), "i");
const holdsRule = (text: string) => DECIDES.test(text) || GENERAL.test(flat(text));
// a one-time yes counts only when its question names one act on one definite thing: "Push it?", "Restart now?", "Close the 4 frozen helpers?", "Release 1.0.352?"
const DOES = `(?:${ACT}|put(?: out)?|start|edit|allow|sign in(?: to)?)`;
const COUNT = "(?:\\d+|two|three|four|five|six|seven|eight|nine|ten)(?! (?:seconds?|minutes?|hours?|days?|weeks?|months?|times?|am|pm)\\b)(?= \\w)";
const ONE_THING = new RegExp([
  "\\b(?:this|these|now|today|tonight|both)\\b|#\\d|\\b(?:pr|card) \\d",
  `\\b${DOES} (?:it\\b|(?:the )?v?\\d+\\.\\d)`,
  `(?:^|[:,] |\\b(?:the|these|its|all|${DOES}) )${COUNT}`,
  "(?:^|\\s)(?:[이그]|이번|오늘|지금) |(?:^|\\s)[이그](?:거|것|걸)|\\d+ ?(?:개(?!월)|건|대)|[두세네] ?(?:개|건|대)",
].join("|"), "i");
// one verb, one name: "Restart Home?"
const NAMED = /^\w+ [A-Z][a-z]*[a-rt-z]\?$/;
// "the app" is one thing only where nothing says when or how it goes: "Close the panel with Escape?" is how it works
const THE_THING = new RegExp(`\\b${DOES} (?:(?:just|only) )?(?:the|your|my|(?!(?:any|every|some)(?:one|body)\\b)\\w+['’]s) \\w`, "i");
const HOW = /\b(?:until|before|without|with|by|at|once(?! (?:its|ci)\b)|on(?! \S+\.\S))\b/i;
// "live on Harbor News" is where, not when
const LIVE_ON = /\blive on (?=[A-Z])/g;
// words in brackets explain the thing, unless they say when
const ASIDE = /\s*\((?!at\b|[^()]*(?:\b(?:when(?:ever)?|once|if|after|while|until|on)\b|[가-힣]))[^()]*\)/gi;
// what comes after these is about any time it happens, so its words name nothing
const WHEN_CLAUSE = /\b(?:when(?:ever)?|once|if|after|while|until|unless)\b[^,.?!;:]*/gi;
// a trigger anywhere in the question makes it a habit, whatever else it names: "Close this panel on Escape?", never "Restart it on your Home PC?" or "Merge it once the checks are green?"
const TRIGGER = new RegExp([
  "\\b(?:when|upon|as soon as|in case|overnight|after|if|at(?! \\S+\\.\\w| (?:once|last|least)\\b))\\b|^once\\b",
  "(?<!\\b(?:turn|turns|switch|based) )\\bon\\b(?! (?:hold|top)\\b| \\S+\\.\\w| github\\b| (?:(?:the|your|my|his|her|their|this|both|\\w+['’]s) )?(?:\\w+ )?(?:home|pcs?|computers?|desktop|phones?|laptop|mac|servers?|site|page|staging|production)(?:[,.?!:;]|$| (?:now|today|tonight|and|as|so|too|first)\\b))",
  "\\b(?:while|unless|during)\\b|\\b(?:before|until)\\b(?! (?:the|its|my|your|you|i|we|this|that|today|tonight|tomorrow|\\d+)\\b)",
  "\\bonce (?!(?:its|ci|the|this|these|both|all|you|i|for)\\b)\\w",
  "\\b(?:with|by) (?:(?:an?|one) )?(?:click|tap|swipe|key|shortcut|esc(?:ape)?|enter|ctrl|cmd|alt)\\b|\\bby \\w+ing\\b",
  "때(?!문)|(?:^|\\s)(?:후|뒤)에?\\s|\\s시에?[\\s,]|나서\\s|자마자|경우|동안|(?:밤|새벽|아침|저녁|주말)에|[가-힣](?<!화|장|그러|그렇다)면(?:[\\s,?？]|$)|(?:키|클릭|버튼|탭)으?로",
].join("|"), "i");
// "Push?", "Merge them?": the sentence before says what
const BARE = new RegExp(`^(?:(?:shall|should) i )?${DOES}(?:(?: and | ?\\+ ?|, )${DOES})*( them)?(?: as (?:a )?prs?)?(?: to (?:\\w+ )?\\w+)?(?:, with [^?]*)?\\?$`, "i");
const NAMES_ONE = /^(?:the|your|this) |#\d|\b(?:checked|passed|ready|built|green)\b/i;
const NAMES_SOME = new RegExp(`^(?:(?:the|all|these) )?(?:both\\b|${COUNT})`, "i");

// the answer can name it: "Allow this edit", "Push all 8", never "these edits", which can be a kind
const ANSWER_NAMES = /\b(?:this|both) (?!one\b|now\b|today\b|tonight\b)\w|\ball \d/;

// what the edit an answer names is for, not when to allow it: "Allow the fix so the menu closes when you click away?"
const PURPOSE = /\b(?:so|that|which|whether|because)\b[^?？]*/gi;

/** The question's sentences, and those of them that ask; all of them when none does. */
function sentencesOf(asked: string) {
  const all = flat(asked).replace(ASIDE, "").replace(LIVE_ON, "live to ").split(/(?<=[.!?？])\s+/);
  const asks = all.filter((sentence) => /[?？]$/.test(sentence));
  return { all, asks: asks.length ? asks : all };
}
const triggered = (asked: string) => sentencesOf(asked).asks.some((sentence) => TRIGGER.test(sentence));

const PART = "(?:\\b(?:panel|pane|window|card|page|menu|pop-?up|dialog|drawer|sidebar|tab|button|banner|list|bar|section|view)s?\\b|창|패널|카드|페이지|메뉴|팝업|화면|버튼|탭)";
// closed once and gone, unlike a part of the app, which closes each time it is used
const CLOSED_ONCE = new RegExp(`(\\b(?:(?:finished|frozen) windows|(?:pull request|pr|issue|helper|terminal)s?)\\b(?! ${PART})|(?:헬퍼|도우미|터미널|이슈)(?! ?${PART}))|${PART}`, "i");
const PLAYS = /\b(?:animation|timer|countdown|video|clip|song|music|sound|tour|game)s?\b|애니메이션|타이머|영상|노래/i;
const JOINS_PARTS = new RegExp(`\\bmerge (?:[\\w-]+ ){0,3}${PART}(?:(?<=s)(?! (?:\\w+ )?(?:fix|change|edit|update|work|pr)(?:e?s)?\\b)|(?= (?:and|with|into)\\b))|\\bmerge (?!.*\\b(?:prs?|pull requests?|branch(?:es)?|commits?)\\b).*\\binto (?:one|a single)\\b|${PART}.*합[치칠]`, "i");
const MOVES = /\bpush\b.*\b(?:left|right(?! (?:now|away)\b)|(?:up|down)(?=[,.?!])|aside|sideways|to the (?:side|top|bottom|edge|front|back))\b/i;
const ALLOWS_EDIT = /\b(?:this|these|both|one|the|\d+|two|three|four) (?:(?!(?:to|bots?|helpers?)\b)[\w-]+ ){0,3}(?:edit|read|file|test|change|fix|script|command)(?:e?s)?\b/i;

/** The same verb is also what an app does or how a screen is laid out: "Close this panel?", "Merge these two menus?", "Restart this animation?". */
function appDoes(pick: string, asked: string): boolean {
  const { asks } = sentencesOf(asked);
  const ask = asks.join(" ");
  // "Close them?" leans on the sentence before it
  const thing = (verb: string) => {
    const after = new RegExp(`\\b${verb}\\b(.*)`, "i").exec(ask)?.[1] ?? ask;
    return /^\s*(?:it|them|both)?\s*(?:now)?\s*[?？]/i.test(after) ? asked : after;
  };
  if (/\bclose\b/.test(pick) && !(CLOSED_ONCE.exec(thing("close")) ?? CLOSED_ONCE.exec(asked))?.[1]) return true;
  if (/\brestart\b/.test(pick) && PLAYS.test(thing("restart"))) return true;
  if (/^(?:yes,? )?allow\b/.test(pick) && !ANSWER_NAMES.test(pick) && !ALLOWS_EDIT.test(ask)) return true;
  return JOINS_PARTS.test(ask) || MOVES.test(ask);
}

function namesOneAct(asked: string): boolean {
  const { all, asks } = sentencesOf(asked);
  return asks.some((sentence) => {
    if (ONE_THING.test(sentence.replace(WHEN_CLAUSE, "")) || NAMED.test(sentence) || (THE_THING.test(sentence) && !HOW.test(sentence))) return true;
    const bare = BARE.exec(sentence);
    const before = bare && all[all.indexOf(sentence) - 1];
    return Boolean(before && !TRIGGER.test(before) && !HOW.test(before) && (NAMES_SOME.test(before) || (!bare[1] && NAMES_ONE.test(before))));
  });
}
const NOT_NOW = /^(?:(?:hold|skip)(?: it)?|wait(?: .*)?|not (?:yet|now|today)|later|leave it|talk (?:first|more)|change (?:something|it|first)(?: first)?|tweak (?:it |something )?first|show me(?: first)?)$/i;
// a card's other button that only turns the yes down or puts it off, in any words
const DECLINES = /^(?:no,? )?(?:no|nope|not|don['’]?t|do not|hold|wait|skip|cancel|later|leave|show me|let me)\b[^,;]*$/i;

const yesWords = (text: string) => flat(text.replace(PICK_RECOMMENDATION, " ")).toLowerCase().replace(/[.!]+$/, "");
/** What a one-time yes says to do, so "Push it now" and "push it" are one yes and "Merge" another; undefined for any other words. */
const yesTo = (text: string) => {
  const words = yesWords(text);
  return ONCE.test(words) || GO.test(words) ? [...new Set(words.match(new RegExp(`\\b(?:${ACT})\\b`, "g")))].sort().join(" ") : undefined;
};

/** A yes to one push, merge, deploy, release, file edit, permission, restart, sign-in, close or "ready? go", tapped or typed as the whole message, to a question that names that one act: over once done, so never loaded. Anything less clear is lasting. */
export function onceOnly(entry: Pick<PickEntry, "key" | "picked" | "said" | "asked" | "over" | "tweaks" | "tapped" | "typed">): boolean {
  if (!(entry.tapped || entry.typed) || entry.tweaks.length || (entry.said !== undefined && flat(entry.said) !== flat(entry.picked))) return false;
  // a real alternative, or a yes over the bot's own pick, is a choice
  if (entry.over.some((option) => PICK_RECOMMENDATION.test(option) || !NOT_NOW.test(flat(option)))) return false;
  const pick = yesWords(entry.picked);
  const asked = entry.asked ?? entry.key;
  if (holdsRule(asked)) return false;
  // "Done" reports one thing, whatever "when" asked for it; "Start" to "Start helpers when ready?" does not
  if (GO.test(pick)) return GO_ASKED.test(/\bdone\b/.test(pick) ? asked : asked.replace(WHEN_CLAUSE, "")) && !(/\bstart\b/.test(pick) && triggered(asked));
  if (!ONCE.test(pick) || triggered(ANSWER_NAMES.test(pick) ? asked.replace(PURPOSE, "") : asked) || appDoes(pick, asked)) return false;
  // typed with no question before it, "push it" names its one thing itself
  return ANSWER_NAMES.test(pick) || namesOneAct(asked) || (Boolean(entry.typed) && !entry.asked && namesOneAct(pick));
}

/** The user's whole message is a one-time yes to what was asked. */
export const onceAnswer = (text: string, asked = "") => onceOnly({ key: "", picked: text, said: text, asked: asked || undefined, over: [], tweaks: [], typed: true });
const putsOff = (text: string) => NOT_NOW.test(flat(text)) || DECLINES.test(flat(text));
/** An answer that only puts one act off, such as "Hold until Friday": all a one-time yes ends when nothing but a key links the two. */
export const onHold = (text: string) => !holdsRule(text) && (NOT_NOW.test(flat(text)) || /^(?:no,? )?(?:hold|wait|not (?:yet|now)|later|skip)\b[^,;]*$/i.test(flat(text)));
// a rule typed on a card outlives the card's one act
export const RULE = /\b(?:always|never \w|every ?time|each time|whenever|from now on|without asking|ask me before)|항상|매번|앞으로/i;

/** What a one-time yes beat on its card: each other way the card offered, which makes it a choice; a button that only says no is none. */
export function cardOver(picked: string, options: readonly string[], noted: string[]): string[] {
  const yes = yesTo(picked);
  if (yes === undefined || !options.length) return noted;
  const ways = options.filter((option) => yesTo(option) !== yes && (PICK_RECOMMENDATION.test(option) || !putsOff(option)));
  return [...new Set([...noted.filter((option) => NOT_NOW.test(flat(option)) || !DECLINES.test(flat(option))), ...ways])];
}

const askedKey = (entry: PickEntry) => (entry.asked ? `asked\0${flat(entry.asked).toLowerCase()}` : undefined);

/** A one-time yes ends what was said before it to its card, or to the same question in the same chat. By a key alone, its own or the note-taker's, it ends only a hold that belongs to no other card and no other chat; a rule always stays. An old line with no chat on record is judged by its words and key. */
function settles(yes: PickEntry, old: PickEntry, keys = [slotOf(yes)], thread = yes.thread): boolean {
  if (!isCurrentPick(old) || entryTime(old) >= entryTime(yes) || RULE.test(old.picked)) return false;
  if (old.thread && old.thread !== thread) return false;
  const [card, asked] = [questionOf(yes), askedKey(yes)];
  return (card !== undefined && card === questionOf(old)) || (asked !== undefined && asked === askedKey(old))
    || (keys.includes(slotOf(old)) && !old.picture && !old.tapped && !questionOf(old) && !holdsRule(old.asked ?? old.key) && !triggered(old.asked ?? old.key) && onHold(old.picked));
}

const stems = (text: string) => new Set(pickKey(text).split(" ").filter((word) => word.length >= 3).map((word) => word.slice(0, 4)));

/** Two names of one option: the same letter or number with one name's words all in the other, else the same words. */
export function sameOption(a: string, b: string): boolean {
  const [x, y] = [LABELED.exec(a.trim())?.[1]?.toLowerCase(), LABELED.exec(b.trim())?.[1]?.toLowerCase()];
  const [p, q] = [a.trim().replace(LABELED, ""), b.trim().replace(LABELED, "")];
  if (!x || !y) return pickKey(p) === pickKey(q);
  const [s, t] = [stems(p), stems(q)];
  const within = (inner: Set<string>, outer: Set<string>) => [...inner].every((stem) => outer.has(stem));
  return x === y && (within(s, t) || within(t, s));
}

const identity = (entry: PickEntry) => entry.source ?? createHash("sha256").update(JSON.stringify(entry.messageId
  ? [pickKey(entry.key), entry.thread, entry.messageId]
  : [pickKey(entry.key), entry.id, entry.picked, entry.said, entry.at])).digest("hex");

export { entryTime, pickStamp } from "../shared/timeline-time.ts";

/** The newest time the user touched it: the pick, a fresh tap or a tweak. */
export const touchedAt = (entry: PickEntry) => Math.max(...[entry, ...entry.tweaks.map(({ at }) => ({ id: at }))].map(entryTime));

/** Entries and the text above them; lines it does not know stay with their entry. */
export function parseTimeline(text: string): Timeline {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const first = lines.findIndex((line) => ENTRY.test(line));
  const head = (first < 0 ? lines : lines.slice(0, first)).join("\n").trimEnd();
  const entries: PickEntry[] = [];
  for (const line of first < 0 ? [] : lines.slice(first)) {
    const heading = ENTRY.exec(line);
    if (heading) {
      const entry: PickEntry = { id: heading[1]!, key: heading[2]!, picked: "", over: [], overPictures: [], files: [], tweaks: [], extra: [] };
      if (heading[3]) entry.replacedBy = heading[3];
      entries.push(entry);
      continue;
    }
    const entry = entries.at(-1)!;
    const tweak = TWEAK.exec(line);
    const [, field, value = ""] = (!tweak && FIELD.exec(line)) || [];
    if (tweak) entry.tweaks.push({ at: tweak[1]!, said: tweak[2]! });
    else if (field === "Picked") entry.picked = value.replace(/^~~(.*)~~$/, "$1");
    else if (field === "Kind" && value === "goal") entry.kind = "goal";
    else if (field === "Done" && value === "yes") entry.done = true;
    else if (field === "Picture") entry.picture = value ? pictureOf(value) : undefined;
    else if (field === "Over") entry.over = list(value);
    else if (field === "Over pictures") entry.overPictures = list(value).map(pictureOf);
    else if (field === "Said") entry.said = value.replace(/^"(.*)"$/, "$1");
    else if (field === "Files") entry.files = list(value);
    else if (field === "Source" && /^[a-f0-9]{64}$/.test(value)) entry.source = value;
    else if (field === "Tapped" && (value === "yes" || value === "once")) entry.tapped = true;
    else if (field === "Typed" && value === "yes") entry.typed = true;
    else if (field === "Thread" && /^[\w-]+$/.test(value)) entry.thread = value;
    else if (field === "Message" && /^[\w-]+$/.test(value)) entry.messageId = value;
    else if (field === "Question" && /^[\w-]+$/.test(value)) entry.questionId = value;
    else if (field === "Asked" && value) entry.asked = value;
    else if (field === "Binding" && (value === "verified" || value === "unbound")) entry.binding = value;
    else if (field === "At" && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) entry.at = Number(value);
    else entry.extra.push(line);
  }
  for (const entry of entries) while (entry.extra.length && !entry.extra.at(-1)!.trim()) entry.extra.pop();
  return { head, entries };
}

export function renderTimeline({ head, entries }: Timeline): string {
  // Older PCs rank plain words above taps and keep unknown fields at the end.
  const overWords = new Set(entries.filter((entry) => !entry.tapped).map((entry) => entry.replacedBy));
  const blocks = entries.map((entry) => {
    const settled = entry.tapped && overWords.has(entry.id) && onceOnly(entry);
    return [
      `## ${entry.id} | ${entry.key} | ${entry.replacedBy ? `replaced by ${entry.replacedBy}` : "current"}`,
      `- Picked: ${entry.replacedBy ? `~~${entry.picked}~~` : entry.picked}`,
      ...(entry.kind ? [`- Kind: ${entry.kind}`] : []),
      ...(entry.done ? ["- Done: yes"] : []),
      ...(entry.picture ? [`- Picture: ${pictureText(entry.picture)}`] : []),
      ...(entry.over.length ? [`- Over: ${entry.over.join(SEPARATOR)}`] : []),
      ...(entry.overPictures.length ? [`- Over pictures: ${entry.overPictures.map(pictureText).join(SEPARATOR)}`] : []),
      ...(entry.said === undefined ? [] : [`- Said: "${entry.said}"`]),
      ...(entry.files.length ? [`- Files: ${entry.files.join(SEPARATOR)}`] : []),
      ...(entry.source ? [`- Source: ${entry.source}`] : []),
      ...(entry.at === undefined ? [] : [`- At: ${entry.at}`]),
      ...(entry.tapped && !settled ? ["- Tapped: yes"] : []),
      ...(entry.typed ? ["- Typed: yes"] : []),
      ...(entry.thread ? [`- Thread: ${entry.thread}`] : []),
      ...(entry.messageId ? [`- Message: ${entry.messageId}`] : []),
      ...(entry.questionId ? [`- Question: ${entry.questionId}`] : []),
      ...(entry.asked ? [`- Asked: ${entry.asked}`] : []),
      ...(entry.binding ? [`- Binding: ${entry.binding}`] : []),
      ...entry.tweaks.map(({ at, said }) => `- Tweak ${at}: "${said}"`),
      ...entry.extra,
      ...(settled ? ["- Tapped: once"] : []),
    ].join("\n");
  });
  return `${[head || `${TITLE}\n\n${INTRO}`, ...blocks].join("\n\n")}\n`;
}

/** The old "# Older decisions" roll file becomes the first section, its lines kept word for word. */
function timelineHead(head: string): string {
  if (!head.trim()) return `${TITLE}\n\n${INTRO}`;
  if (head.trimStart().startsWith(TITLE)) return head;
  const lines = head.split("\n");
  const body = /^#\s+older decisions\s*$/i.test(lines[0]!.trim()) ? lines.slice(1) : lines;
  return [TITLE, "", INTRO, "", LEGACY, ...(body[0]?.trim() ? [""] : []), ...body].join("\n");
}

/** Lands changes in the order the user said them, in one text: a pick on a question with a current pick replaces it, a tweak appends to the current pick. A one-time yes lands only to end an earlier answer, else it goes to `unsaved`. Null when nothing changed. */
export function applyPicks(text: string, changes: readonly PickChange[], unsaved = new Set<PickChange>(), messages?: ReadonlyMap<string, Message>): { text: string; picks: number; tweaks: number; replaced: number } | null {
  const { head, entries } = parseTimeline(text);
  const ids = new Set(entries.map((entry) => entry.id));
  const fresh = (base: string) => {
    let id = base;
    for (let n = 2; ids.has(id); n += 1) id = `${base} (${n})`;
    ids.add(id);
    return id;
  };
  const addPick = (entry: PickEntry) => {
    const question = entry.questionId && messages?.get(entry.questionId);
    const answer = entry.messageId && messages?.get(entry.messageId);
    if (question && answer && entry.binding === "verified") {
      saveQuestion(entry, question, answer);
      const report = question.card?.came;
      if (report) saveReport(entry, question, messages?.get(report.messageId));
    }
    entries.push(entry);
  };
  let picks = 0;
  let tweaks = 0;
  let replaced = 0;
  let retyped = false;
  // a revised card answer keeps its card's key; a tweak under the note-taker's key follows it
  const moved = new Map<string, string>();
  // a tweak said with its pick lands after it
  for (const change of [...changes].sort((a, b) => a.at - b.at || Number(a.kind === "tweak") - Number(b.kind === "tweak"))) {
    const asked = clip(change.key.replace(/\|/g, "/"), KEY_MAX);
    if (!pickKey(asked)) continue;
    const slot = slotOf({ kind: change.kind, key: asked });
    const card = change.kind === "pick" && change.binding && change.binding !== "unbound" && change.binding.questionId !== change.binding.messageId ? change.binding : undefined;
    // a change said to the yes in the same lines makes it more than a yes
    if (change.kind === "pick" && !changes.some((other) => other.kind === "tweak" && other.at >= change.at && [change.key, change.noted].some((key) => key !== undefined && pickKey(key) === pickKey(other.key)))) {
      const yes: PickEntry = {
        id: pickStamp(change.at), at: change.at, key: asked, picked: flat(change.picked), said: flat(change.said), over: change.over ?? [], overPictures: [], files: [], tweaks: [], extra: [],
      };
      if (change.typed) yes.typed = true;
      else if (change.tapped) yes.tapped = true;
      if (change.asked) yes.asked = flat(change.asked);
      if (card) Object.assign(yes, { thread: card.thread, messageId: card.messageId, questionId: card.questionId, binding: "verified" });
      if (onceOnly(yes)) {
        if (entries.some((entry) => (card ? entry.thread === card.thread && entry.messageId === card.messageId && entry.questionId === card.questionId : entry.at === change.at && entry.picked === yes.picked))) continue;
        const noted = change.noted ? [slotOf({ key: clip(change.noted.replace(/\|/g, "/"), KEY_MAX) })] : [];
        const chat = change.binding && change.binding !== "unbound" ? change.binding.thread : change.thread;
        const settled = entries.filter((entry) => settles(yes, entry, [slot, ...noted], chat));
        if (!change.legacy && !change.revises && settled.every(onceOnly)) {
          unsaved.add(change);
          continue;
        }
        yes.id = fresh(yes.id);
        yes.key = settled.at(-1)?.key ?? asked;
        for (const entry of settled) entry.replacedBy = yes.id;
        if (change.legacy) entries.push({ id: fresh(change.legacy.day), key: yes.key, replacedBy: yes.id, picked: clip(change.legacy.line, PICKED_MAX), over: [], overPictures: [], files: [], tweaks: [], extra: [] });
        addPick(yes);
        picks += 1;
        replaced += settled.length + (change.legacy ? 1 : 0);
        continue;
      }
    }
    if (change.kind === "pick" && change.tapped && card) {
      // a verified tap is the user's answer to its own card, apart from every other card whatever their keys
      const own = cardSlot(card);
      // the user's whole answer, never cut: its last words can hold it back
      const picked = flat(change.picked);
      // one answer per card a reply answers, however many keys the note-taker files it under
      if (!picked || entries.some((entry) => entry.thread === card.thread && entry.messageId === card.messageId && entry.questionId === card.questionId)) continue;
      const pressed = entries.findLast((entry) => !entry.replacedBy && !entry.kind && entry.tapped && cardOf(entry) === own);
      // a typed pick on this card beats a press of its options; a newer typed answer to the card replaces it
      const typedPick = pressed ? undefined : entries.findLast((entry) => !entry.replacedBy && !entry.kind && !entry.tapped && questionOf(entry) === own);
      if (typedPick && !change.typed) continue;
      const mine = pressed ?? typedPick;
      let key = mine?.key ?? asked;
      const follow = (to: string) => {
        if (change.noted) moved.set(slotOf({ key: clip(change.noted.replace(/\|/g, "/"), KEY_MAX) }), slotOf({ key: to }));
      };
      if (mine) {
        // only a newer tap answers the card again: a replayed older one never lands
        if (change.at <= entryTime(mine)) continue;
        if (slotOf(mine) !== slot) moved.set(slot, slotOf(mine));
        // the same option tapped again renews the answer as of now
        if (flat(mine.picked) === picked) {
          mine.at = change.at;
          if (change.asked) mine.asked = flat(change.asked);
          if (change.typed && mine.tapped) {
            delete mine.tapped;
            mine.typed = true;
          }
          retyped = true;
          follow(mine.key);
          continue;
        }
      } else {
        // another question's pick under the same key stays beside it
        for (let n = 2; entries.some((entry) => !entry.replacedBy && slotOf(entry) === slotOf({ key })); n += 1) key = `${clip(asked, KEY_MAX - ` (${n})`.length)} (${n})`;
        if (key !== asked) moved.set(slot, slotOf({ key }));
      }
      const id = fresh(pickStamp(change.at));
      if (mine) {
        mine.replacedBy = id;
        replaced += 1;
      }
      if (change.legacy) {
        entries.push({ id: fresh(change.legacy.day), key, replacedBy: id, picked: clip(change.legacy.line, PICKED_MAX), over: [], overPictures: [], files: [], tweaks: [], extra: [] });
        replaced += 1;
      }
      const entry: PickEntry = {
        id, key, picked,
        over: (change.over ?? []).map((option) => clip(option, PICKED_MAX).replace(/;/g, ",")).filter(Boolean),
        overPictures: card.overPictures, said: flat(change.said), files: card.files, tweaks: [], extra: [],
        thread: card.thread, messageId: card.messageId, questionId: card.questionId, binding: "verified", at: change.at,
      };
      // a typed answer is never beaten by a press, here or in a merge
      if (change.typed) entry.typed = true;
      else entry.tapped = true;
      if (change.asked) entry.asked = flat(change.asked);
      if (card.picture) entry.picture = card.picture;
      addPick(entry);
      follow(key);
      picks += 1;
      continue;
    }
    // a later answer to the same question is that question's pick, whatever key the note-taker gave it; an answer to another question never replaces a card's answer by key
    const current = (card ? entries.findLast((entry) => !entry.replacedBy && !entry.kind && questionOf(entry) === cardSlot(card) && entry.messageId !== card.messageId) : undefined)
      ?? entries.findLast((entry) => !entry.replacedBy && slotOf(entry) === (moved.get(slot) ?? slot) && !(card && cardOf(entry)));
    let key = current?.key ?? asked;
    // another question's pick under the same key stays beside it, under its own label
    if (change.kind === "pick" && !current) for (let n = 2; entries.some((entry) => !entry.replacedBy && slotOf(entry) === slotOf({ key })); n += 1) key = `${clip(asked, KEY_MAX - ` (${n})`.length)} (${n})`;
    if (current ? slotOf(current) !== slot : key !== asked) moved.set(slot, slotOf({ key }));
    if (change.kind === "goal") {
      // a replayed batch from before the current entry never lands on it
      if (current && change.at < entryTime(current)) continue;
      const open = current?.kind === "goal" && !current.done ? current : undefined;
      const goal = change.done ? open && DONE : flat(change.goal ?? "");
      if (!goal || (open && !change.done && same(open.picked, goal))) continue;
      const id = fresh(pickStamp(change.at));
      if (current) {
        current.replacedBy = id;
        replaced += 1;
      }
      entries.push({ id, key, picked: goal, kind: "goal", ...(change.done ? { done: true } : {}), over: [], overPictures: [], files: [], tweaks: [], extra: [] });
      picks += 1;
      continue;
    }
    const said = clip(change.said, SAID_MAX);
    const stamp = pickStamp(change.at);
    const tapped = change.kind === "pick" && Boolean(change.tapped);
    // a typed pick beats a tapped one whenever either was said, so it skips the replay guard below
    const overTap = change.kind === "pick" && !tapped && current?.tapped;
    // a replayed batch from before the current pick never lands on it
    if (current && change.at < entryTime(current) && !overTap) continue;
    if (tapped && current && !current.tapped) continue;
    if (change.kind === "tweak") {
      const last = current?.tweaks.at(-1);
      // a retried batch or an ask said twice in a row adds nothing; asking again after a reversal does
      if (!current || !said || (last && same(last.said, said)) || current.tweaks.some((tweak) => tweak.at === stamp && same(tweak.said, said))) continue;
      current.tweaks.push({ at: stamp, said });
      tweaks += 1;
      continue;
    }
    const picked = clip(change.picked, PICKED_MAX);
    if (!picked) continue;
    const binding = change.binding === "unbound" ? "unbound" : change.binding && "verified";
    const evidence: Partial<PickBinding> = change.binding === "unbound" ? {} : change.binding ?? change;
    if (evidence.messageId && entries.some((entry) => entry.messageId === evidence.messageId && entry.thread === evidence.thread && pickKey(entry.key) === pickKey(key))) continue;
    // a tap is the user's own selected words, so only the whole text names the same option
    if (current && (tapped ? flat(current.picked) === picked : sameOption(current.picked, picked))) {
      // a re-pick whose question never names the pick keeps the verified picture and time
      const proven = binding !== "verified" || current.binding !== "verified" || evidence.named;
      if (proven && (overTap || (binding === "verified" && (current.binding === "unbound" || (current.binding === "verified" && !tapped && !current.tapped))))) {
        // pinned first: the identity hashes the time, and a merge must still find the tap
        current.source = identity(current);
        delete current.tapped;
        current.at = binding === "unbound" ? undefined : change.at;
        current.binding = binding;
        if (evidence.messageId || binding === "unbound") {
          current.thread = evidence.thread;
          current.messageId = evidence.messageId;
          current.questionId = evidence.questionId;
          current.said = said;
          current.files = evidence.files ?? [];
          current.picture = evidence.picture;
          current.overPictures = evidence.overPictures ?? [];
        }
        retyped = true;
      }
      continue;
    }
    const id = fresh(binding === "unbound" ? stamp.slice(0, 10) : stamp);
    if (change.legacy) {
      entries.push({ id: fresh(change.legacy.day), key, replacedBy: id, picked: clip(change.legacy.line, PICKED_MAX), over: [], overPictures: [], files: [], tweaks: [], extra: [] });
      replaced += 1;
    }
    if (current) {
      current.replacedBy = id;
      replaced += 1;
    }
    const entry: PickEntry = {
      id, key, picked,
      over: (change.over ?? []).map((option) => clip(option, PICKED_MAX).replace(/;/g, ",")).filter(Boolean),
      overPictures: evidence.overPictures ?? [],
      said,
      files: evidence.files ?? [],
      tweaks: [],
      extra: [],
    };
    if (evidence.picture) entry.picture = evidence.picture;
    if (tapped) entry.tapped = true;
    if (evidence.thread) entry.thread = evidence.thread;
    if (evidence.messageId) entry.messageId = evidence.messageId;
    if (evidence.questionId) entry.questionId = evidence.questionId;
    if (change.asked) entry.asked = flat(change.asked);
    if (binding) entry.binding = binding;
    if (binding !== "unbound" && (evidence.messageId || change.at % 60_000)) entry.at = change.at;
    addPick(entry);
    picks += 1;
  }
  for (const entry of sharedSources(entries)) {
    entry.source = identity(entry);
    holdSources(entry);
  }
  if (!picks && !tweaks && !retyped) return null;
  return { text: renderTimeline({ head: timelineHead(head), entries }), picks, tweaks, replaced };
}

/** The timeline already holds every pick, tweak and older line of a set-aside copy, so the copy has nothing left to recover. */
export function timelineHolds(text: string | null, copy: string): boolean {
  const main = parseTimeline(text ?? "");
  const held = new Map(main.entries.map((entry) => [identity(entry), entry]));
  const lines = new Set(main.head.split("\n").map((line) => line.trim()));
  const { head, entries } = parseTimeline(copy);
  const boilerplate = (line: string) => !line || line.startsWith("<!--") || line === TITLE || line === INTRO || line === LEGACY || /^#\s+older decisions$/i.test(line);
  return head.split("\n").every((line) => boilerplate(line.trim()) || lines.has(line.trim())) && entries.every((entry) => {
    const kept = held.get(identity(entry));
    return kept !== undefined && entry.tweaks.every(({ at, said }) => kept.tweaks.some((tweak) => tweak.at === at && tweak.said === said));
  });
}

const isCurrentPick = (entry: PickEntry) => !entry.replacedBy && !entry.kind;
const isOpenGoal = (entry: PickEntry) => !entry.replacedBy && entry.kind === "goal" && !entry.done;

/** Current picks, goals left out: they have their own slot and block. */
export function currentPicks(text: string | null | undefined): PickEntry[] {
  return text ? parseTimeline(text).entries.filter(isCurrentPick) : [];
}

let lastRead: { text: string; entries: PickEntry[]; picks: PickEntry[] } | undefined;

// The rest list and the prompt read the same timeline. Editors still get their own copy from currentPicks.
function promptTimeline(text: string) {
  if (!lastRead || lastRead.text !== text) {
    const entries = parseTimeline(text).entries;
    lastRead = { text, entries, picks: entries.filter(isCurrentPick) };
  }
  return lastRead;
}

export const readPicks = (timeline: string | null): readonly PickEntry[] => timeline ? promptTimeline(timeline).picks : [];

function openGoals(text: string | null | undefined): PickEntry[] {
  return text ? parseTimeline(text).entries.filter(isOpenGoal) : [];
}

/** The Timeline's entries without finished goals: a goal is not a pick, so once done it leaves the page. */
export function timelineEntries(entries: PickEntry[]): PickEntry[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const finished = (entry: PickEntry) => {
    const seen = new Set<string>();
    for (let each: PickEntry | undefined = entry; each && !seen.has(each.id); each = each.replacedBy ? byId.get(each.replacedBy) : undefined) {
      if (each.done) return true;
      seen.add(each.id);
    }
    return false;
  };
  return entries.filter((entry) => entry.kind !== "goal" || !finished(entry));
}

/** Concurrent PCs can reuse a minute id; content breaks ties and gives each pick a stable slot. */
export function mergeTimelines(a: string, b: string): string | null {
  // Result comments must not change the tie break for same-minute wishes in a prompt.
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const visible = (text: string) => text.replace(/^<!-- (?:Expected|Actual) .* -->\r?\n/gm, "");
  const timelines = [a, b].sort((x, y) => compare(visible(x), visible(y)) || compare(x, y)).map(parseTimeline);
  if (timelines.every(({ entries }) => !entries.length)) return null;
  const merged = new Map<string, PickEntry>();
  const parents = new Map<string, Set<string>>();
  const unique = <T>(x: T[], y: T[]) => [...new Map([...x, ...y].map((item) => [JSON.stringify(item), item])).values()];
  const union = <T>(x: T[], y: T[]) => unique(x, y).sort((x, y) => compare(JSON.stringify(x), JSON.stringify(y)));
  // same-minute tweaks keep the order they were said in; the sort is stable
  const said = (x: Tweak[], y: Tweak[]) => unique(x, y).sort((x, y) => compare(x.at, y.at));
  // a retyped tap keeps the tap's identity, so another PC's copy of the typed message alone joins it by that message
  const pinned = new Map(timelines.flatMap(({ entries }) => entries.flatMap((entry) => entry.source && entry.messageId ? [[identity({ ...entry, source: undefined }), entry.source] as const] : [])));
  const slot = (entry: PickEntry) => pinned.get(identity(entry)) ?? identity(entry);
  // what each one-time yes ended on either PC
  const ended = new Map<string, string[]>();
  for (const { entries } of timelines) {
    const sources = new Map(entries.map((entry) => [entry.id, slot(entry)]));
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    for (const entry of entries) {
      const key = slot(entry);
      const next = entry.replacedBy ? sources.get(entry.replacedBy) : undefined;
      // typed beats tapped whatever the order, so a link between them orders nothing
      const ordered = Boolean(entry.tapped) === Boolean(entry.replacedBy && byId.get(entry.replacedBy)?.tapped);
      if (next && next !== key && onceOnly(byId.get(entry.replacedBy!)!)) ended.set(next, [...(ended.get(next) ?? []), key]);
      if (next && next !== key && ordered) parents.set(next, new Set([...(parents.get(next) ?? []), key]));
      const before = merged.get(key);
      if (!before) {
        merged.set(key, { ...entry, source: key, replacedBy: undefined });
        continue;
      }
      const typed = Boolean(before.tapped) !== Boolean(entry.tapped) ? (before.tapped ? entry : before) : undefined;
      const bound = typed ?? (before.binding === "verified" ? before : entry.binding === "verified" ? entry : before.messageId ? before : entry);
      if (bound.messageId || bound.binding === "unbound") {
        // the same option tapped again on one PC renewed the answer's time
        const at = bound.at !== undefined && !typed && before.at !== undefined && entry.at !== undefined ? Math.max(before.at, entry.at) : bound.at;
        const asked = bound.asked ?? (!typed || before.questionId === entry.questionId ? before.asked ?? entry.asked : undefined);
        merged.set(key, { ...bound, at, asked, source: key, replacedBy: undefined, tweaks: said(before.tweaks, entry.tweaks), extra: union(before.extra, entry.extra) });
        continue;
      }
      const both: PickEntry = {
        ...before,
        asked: before.asked ?? entry.asked,
        picture: before.picture ?? entry.picture,
        over: union(before.over, entry.over), overPictures: union(before.overPictures, entry.overPictures),
        files: union(before.files, entry.files), tweaks: said(before.tweaks, entry.tweaks), extra: union(before.extra, entry.extra),
      };
      // one PC saw the tap retyped
      if (before.tapped && !entry.tapped) {
        delete both.tapped;
        both.at = entry.at;
      }
      if (entry.typed && !both.tapped) both.typed = true;
      merged.set(key, both);
    }
  }
  const pending = [...merged.entries()].sort(([a, x], [b, y]) => entryTime(x) - entryTime(y) || compare(a, b));
  const left = new Set(merged.keys());
  const entries: PickEntry[] = [];
  while (pending.length) {
    const ready = pending.findIndex(([key]) => ![...(parents.get(key) ?? [])].some((parent) => left.has(parent)));
    const [key, entry] = pending.splice(Math.max(0, ready), 1)[0]!;
    entries.push(entry);
    left.delete(key);
  }
  const ids = new Set<string>();
  const current = new Map<string, PickEntry>();
  const answers = new Map<string, PickEntry>();
  const placed = new Map<string, PickEntry[]>();
  for (const entry of entries) {
    const base = entry.id.replace(/ \(\d+\)$/, "");
    let id = base;
    for (let n = 2; ids.has(id); n += 1) id = `${base} (${n})`;
    ids.add(id);
    entry.id = id;
    entry.replacedBy = undefined;
    const card = cardOf(entry);
    const names = [entry.source, slotOf(entry), questionOf(entry), askedKey(entry)].filter((name) => name !== undefined);
    const once = !entry.kind && onceOnly(entry);
    // a change of mind to a one-time yes holds even over typed words
    if (once) {
      for (const old of names.flatMap((name) => placed.get(name) ?? [])) if (settles(entry, old)) old.replacedBy = id;
      for (const old of (ended.get(entry.source!) ?? []).flatMap((source) => placed.get(source) ?? [])) if (isCurrentPick(old)) old.replacedBy = id;
    }
    for (const name of names) placed.set(name, [...(placed.get(name) ?? []), entry]);
    if (once) {
      if (card) answers.set(card, entry);
      current.set(slotOf(entry), entry);
      continue;
    }
    const held = current.get(slotOf(entry));
    // a key never links a card's answer to an answer to another question
    const before = held && !apart(held, entry) && !apart(entry, held) ? held : undefined;
    if (before && entry.tapped && !before.tapped) {
      entry.replacedBy = before.id;
      continue;
    }
    // a card's newest answer replaces only that card's last one; another question's answer under the same key stays beside it
    const answer = card ? answers.get(card) : undefined;
    if (entry.tapped && answer?.typed && !answer.replacedBy) {
      entry.replacedBy = answer.id;
      continue;
    }
    if (card) answers.set(card, entry);
    if (answer && !answer.replacedBy) answer.replacedBy = id;
    else if (before && !(card && (before.tapped || before.typed))) before.replacedBy = id;
    current.set(slotOf(entry), entry);
  }
  const head = [...new Set(timelines.flatMap(({ head }) => timelineHead(head).split("\n")))].join("\n");
  return renderTimeline({ head, entries });
}

/** Older keys the user mentioned, then current picks newest last, the newest with what they beat. */
export function pickKeysList(text: string | null | undefined, said = ""): string {
  const current = currentPicks(text);
  const mentioned = new Set(withNouns(words(said)).filter((word) => !skipped(word)));
  const overlap = (key: string) => new Set(withNouns(words(key)).filter((word) => mentioned.has(word)).map(withoutParticle)).size;
  const older = mentioned.size ? current.slice(0, -KEYS_LISTED)
    .map(({ key }, index) => ({ key, index, score: overlap(key) }))
    .filter(({ score }) => score)
    .sort((a, b) => b.score - a.score || b.index - a.index)
    .slice(0, KEYS_LISTED)
    .map(({ key }) => `- ${key}`) : [];
  const recent = current.slice(-KEYS_LISTED)
    .map((entry, index, list) => {
      const lines = [`- ${entry.key}: ${entry.picked}${entry.tweaks.length ? ` (${entry.tweaks.length === 1 ? "1 tweak" : `${entry.tweaks.length} tweaks`})` : ""}`];
      if (index < list.length - KEYS_DETAILED) return lines[0];
      if (entry.picture) lines.push(`  picture: ${pictureText(entry.picture)}`);
      if (entry.over.length) lines.push(`  over: ${entry.over.join(SEPARATOR)}`);
      if (entry.overPictures.length) lines.push(`  over pictures: ${entry.overPictures.map(pictureText).join(SEPARATOR)}`);
      return lines.join("\n");
    });
  return [...older, ...recent].join("\n");
}

/** The tweaks a full prompt line shows, as it shows them. */
export const tweaksShown = (entry: PickEntry) =>
  // a card answer's follow-up is the user's words on it, shown whole: its last words can hold the pick back
  entry.tweaks.slice(-TWEAKS_SHOWN).map(({ at, said }) => ({ at, said: questionOf(entry) ? said : clip(said, TWEAK_SHOWN_MAX) }));

const plainOption = (option: string) => option.replace(PICK_RECOMMENDATION, " ").trim();
function turnedDown({ picked, over }: PickEntry): string | undefined {
  const option = over.find((each) => PICK_RECOMMENDATION.test(each));
  const plain = option && plainOption(option);
  return plain && plain !== plainOption(picked) && !TALK_CHOICE.test(plainOption(picked)) ? option : undefined;
}
function pickLine(entry: PickEntry): string {
  const shown = tweaksShown(entry).map(({ at, said }) => `"${said}" (${monthDay(at)})`);
  const earlier = entry.tweaks.length - shown.length;
  const tweaks = shown.length ? ` + tweaks: ${shown.join(", ")}${earlier ? ` (+${earlier} earlier in memory/${PICKS_FILE})` : ""}` : "";
  const head = `- ${pickHead(entry)}${entry.picture ? ` (${entry.picture.path})` : ""}`;
  const option = turnedDown(entry);
  const override = option ? ` (over your pick: ${plainOption(option)})` : "";
  // never cut: a later condition in a tweak shows however long the pick is
  return `${head}${tweaks}${override}`;
}

// the whole question costs tokens every turn: shown only where the key cut it, for the days a pick is still being built (3 keeps the block under +15%)
const ASKED_SHOWN_MS = 3 * 24 * 60 * 60_000;
const shownAsked = (entry: PickEntry, now: number): PickEntry =>
  entry.asked && entry.key.includes("...") && now - entryTime(entry) <= ASKED_SHOWN_MS ? entry : { ...entry, asked: undefined };

export const shownChoice = (entry: PickEntry, now: number) => pickLine(shownAsked(entry, now));

const headFields = (entry: PickEntry) => (pickKey(entry.key) === pickKey(entry.picked) ? [entry.picked] : [entry.asked ?? entry.key, entry.picked]);
const pickHead = (entry: PickEntry) => headFields(entry).map((field, index) => (index ? field : `${field} (${monthDay(entry.id)})`)).join(": ");

/** The pick alone with its newest words, its picture and earlier tweaks left to the file. */
function shortLine(entry: PickEntry): string {
  const last = tweaksShown(entry).at(-1);
  const count = entry.tweaks.length - 1;
  const left = [...(entry.picture ? ["picture"] : []), ...(count > 0 ? [count === 1 ? "1 tweak" : `${count} tweaks`] : [])];
  return `- ${pickHead(entry)}${last ? ` + now: "${last.said}" (${monthDay(last.at)})` : ""}${left.length ? ` (+${left.join(", ")} on file)` : ""}`;
}

const KEYS_LEAD = "\nAlso current, on file: ";

/** The other current picks by key, as many as fit in `fits` units. */
function keyIndex(entries: PickEntry[], fits = Infinity, lead = KEYS_LEAD, omit?: ReadonlySet<string>): string {
  if (!entries.length) return "";
  const more = (count: number) => (count ? `${count === entries.length ? "" : " "}(+${count} more)` : "");
  let out = lead;
  let used = units(lead);
  for (const [index, entry] of entries.entries()) {
    const part = `${index ? "; " : ""}${entry.key}`;
    const cost = units(part);
    if (used + cost + units(more(entries.length - index - 1)) > fits) {
      if (!index && used + units(more(entries.length)) > fits) return "";
      const count = omit?.size ? entries.slice(index).filter((item) => !omit.has(item.id)).length : entries.length - index;
      if (count) out += `${out === lead ? "" : " "}(+${count} more)`;
      break;
    }
    if (!omit?.has(entry.id)) out += `${out === lead ? "" : "; "}${entry.key}`;
    used += cost;
  }
  return out === lead ? "" : out;
}

// chat goal names accumulate with promptTokens; bounded voice briefs use whole units
function tokenKeyIndex(entries: PickEntry[], room: number, lead: string): string {
  if (!entries.length) return "";
  const more = (count: number) => (count ? `${count === entries.length ? "" : " "}(+${count} more)` : "");
  let out = lead;
  for (const [index, entry] of entries.entries()) {
    const next = `${out}${index ? "; " : ""}${entry.key}`;
    if (promptTokens(next + more(entries.length - index - 1)) > room) return index || promptTokens(out + more(entries.length)) <= room ? out + more(entries.length - index) : "";
    out = next;
  }
  return out;
}

const charTokens = (char: string) => (char.charCodeAt(0) < 128 ? 1 / CHARS_PER_TOKEN : 1);
// promptTokens in whole units (2.6 = 13/5), so running sums stay exact and a block is measured once, not per line
const UNITS_PER_TOKEN = 13;
function units(text: string): number {
  let sum = 0;
  for (const char of text) sum += char.charCodeAt(0) < 128 ? 5 : UNITS_PER_TOKEN;
  return sum;
}

export function promptTokens(text: string): number {
  let tokens = 0;
  for (const char of text) tokens += charTokens(char);
  return tokens;
}

/** `text` cut to `max` estimated tokens, "..." included, so Korean is cut by its own cost. */
function clipTokens(text: string, max: number): string {
  if (promptTokens(text) <= max) return text;
  let out = "";
  let used = promptTokens("...");
  for (const char of text) {
    used += charTokens(char);
    if (used > max) break;
    out += char;
  }
  return `${out.trimEnd()}...`;
}

function formatGoalLines(goals: readonly PinnedGoal[], max: number, byUnits: boolean): string[] {
  const lines = goals.map(({ name, goal }) => `- ${name}: ${goal}`);
  const cost = (line: string) => promptTokens(`${line}\n`);
  if (lines.reduce((sum, line) => sum + cost(line), 0) <= max) return lines;
  const room = max - cost(GOALS_CUT);
  const keysRoom = goals.length * GOAL_TOKENS_MIN > room ? Math.floor(room / 4) : 0;
  const words = Math.max(1, Math.min(goals.length, Math.floor((room - keysRoom) / GOAL_TOKENS_MIN)));
  const named = goals.slice(words).map(({ name }) => ({ key: name }) as PickEntry);
  const lead = `\nAlso open, whole text in memory/${PICKS_FILE}: `;
  const keys = (byUnits ? keyIndex(named, keysRoom * UNITS_PER_TOKEN, lead) : tokenKeyIndex(named, keysRoom, lead)).trimStart();
  let left = room - (keys ? cost(keys) : 0);
  const shown = lines.slice(0, words);
  const order = [...shown.keys()].sort((a, b) => cost(shown[a]!) - cost(shown[b]!));
  for (const [done, index] of order.entries()) {
    const share = left / (order.length - done);
    // a long name gets at most half its line, so the goal's own words still show
    if (cost(shown[index]!) > share) shown[index] = clipTokens(`${clipTokens(`- ${goals[index]!.name}`, Math.floor(share / 2))}: ${goals[index]!.goal}`, share - cost(""));
    left -= cost(shown[index]!);
  }
  return [...shown, ...(keys ? [keys] : []), GOALS_CUT];
}

/** Goal lines within `max` estimated tokens, newest first: short ones whole, long ones sharing what is left; past GOAL_TOKENS_MIN each, the oldest by name only. */
export function goalLines(goals: readonly PinnedGoal[], max: number): string[] {
  return formatGoalLines(goals, max, false);
}

export function pinnedGoals(text: string | null | undefined): PinnedGoal[] {
  return openGoals(text).map((entry) => ({ name: entry.key, goal: entry.picked }));
}

/** Every open goal in words, newest first, within `max`: never folded into the picks' "+N more". */
function goalsBlock(entries: PickEntry[], byUnits = false, max = GOALS_PROMPT_TOKENS): string {
  const goals = entries.filter(isOpenGoal).reverse();
  if (!goals.length) return "";
  return [GOALS_HEADER, ...formatGoalLines(goals.map((entry) => ({ name: `${entry.key} (${monthDay(entry.id)})`, goal: entry.picked })), max - promptTokens(`${GOALS_HEADER}\n`), byUnits)].join("\n");
}

/** The lines of a prompt's own block of current picks: a copy of one elsewhere in it is no pick. */
export function shownPicks(prompt: string): ReadonlySet<string> {
  const at = prompt.lastIndexOf(`${HEADER}\n`);
  const lines = at < 0 ? [] : prompt.slice(at + HEADER.length + 1).split("\n");
  const end = lines.findIndex((line) => !line.startsWith("- "));
  return new Set(end < 0 ? lines : lines.slice(0, end));
}

export function pickShown(entry: PickEntry, lines: ReadonlySet<string>): { fields: string[]; last?: string; cut?: string } | undefined {
  const forms = [entry, { ...entry, asked: undefined }];
  const full = forms.find((each) => lines.has(pickLine(each)));
  const shown = full ?? forms.find((each) => lines.has(shortLine(each)));
  if (!shown) {
    const long = forms.map(pickLine).filter((line) => Buffer.byteLength(line) > REST.line);
    const cut = long.length ? cutLines(lines).find((each) => {
      const [head, tail] = each.split(CUT);
      return long.some((line) => line.startsWith(head!) && line.endsWith(tail!));
    }) : undefined;
    return cut ? { fields: [], cut } : undefined;
  }
  const now = tweaksShown(shown).at(-1)?.said;
  if (!full) return { fields: [...headFields(shown), ...(now ? [now] : [])], last: now };
  const tweaks = tweaksShown(full).map(({ said }) => said);
  const option = turnedDown(full);
  return { fields: [...headFields(full), ...tweaks, ...(full.picture ? [`Picture: ${full.picture.path}`] : []), ...(option ? [`Over: ${option}`] : [])], last: tweaks.at(-1) };
}

/** Up to `bytes` every choice stands in front whole. Over it the oldest leave, those on one subject first, then the rules, then the guards, and the `names` bytes say what left. The `newest` of any kind stay; what then still has no room is cut, to `line` bytes at the least. */
export const REST = { bytes: 40 * 1024, names: 4 * 1024, newest: 20, line: 600 };
const GUARD_BYTES = 120;

const CUT = `... (cut here, the whole answer is in memory/${PICKS_FILE}) ...`;
const headOf = (text: string, bytes: number) => {
  let used = 0;
  let end = 0;
  for (const char of text) {
    if ((used += Buffer.byteLength(char)) > bytes) return text.slice(0, end);
    end += char.length;
  }
  return text;
};
const turned = (text: string) => [...text].reverse().join("");
/** Cut in its middle, as the newest words and most conditions stand last. */
const cutLine = (line: string, bytes: number) => {
  const half = (bytes - Buffer.byteLength(CUT)) / 2;
  return `${headOf(line, half).trimEnd()}${CUT}${turned(headOf(turned(line), half)).trimStart()}`;
};
const cutsIn = new WeakMap<ReadonlySet<string>, string[]>();
const cutLines = (lines: ReadonlySet<string>) => {
  if (!cutsIn.has(lines)) cutsIn.set(lines, [...lines].filter((line) => line.includes(CUT)));
  return cutsIn.get(lines)!;
};

const SETTLED = "Settled before. When a message touches one of these, read it before you act or answer: one search for the subject in memory/resting.md gives the question, the whole answer and the day.";
const GUARDS = " The lines under this one still bind you, in short.";
const OLDER = " Older rules than these stand there too: search it for what you are about to do.";
const noticeOf = (count: number, guards: readonly string[], names: readonly string[], more = "") =>
  `\n${[`${SETTLED}${guards.length ? GUARDS : ""}${more}`, ...guards, `[${count} older ${count === 1 ? "choice" : "choices"}${names.length ? `: ${names.join(", ")}` : ""}]`].join("\n")}`;
export const NOTICE = /^Settled before\.[^\n]*\n((?:- [^\n]*\n)*)\[(\d+) older choices?(?:: ([^\]\r\n]*))?\]/m;

const hangul = (word: string) => /[가-힣]/.test(word);
/** A topic said in two languages, in the first one: up to the change of script nearest its middle. */
const oneTongue = (name: string) => {
  const said = name.split(" ");
  const turns = said.flatMap((word, i) => (i && hangul(word) !== hangul(said[i - 1]!) ? [i] : []));
  const at = turns.sort((a, b) => Math.abs(a - said.length / 2) - Math.abs(b - said.length / 2))[0];
  return said.slice(0, at).join(" ");
};

/** The lines in front for what rests, each list the newest first, as much as `max` bytes hold: the `guards` in a line of their own, then the names of `rules`, then the other names. */
function restNotice(count: number, { guards = [], rules = [], names = [] }: { guards?: readonly string[]; rules?: readonly string[]; names?: readonly string[] }, max = Infinity, more = ""): string {
  const plain = (name: string) => name.toLowerCase().replace(/[\s_-]+/g, "");
  const once = new Map<string, string>();
  for (const name of [...rules, ...names].map(oneTongue)) {
    const own = plain(name);
    const key = [own.replace(/s$/, ""), own.replace(/es$/, ""), own.replace(/ies$/, "y")].find((one) => once.has(one)) ?? own;
    if (!once.has(key)) once.set(key, name);
  }
  let left = max - Buffer.byteLength(noticeOf(count, [], [], more)) - (guards.length ? GUARDS.length : 0);
  const fits = (said: readonly string[], gap: number) => {
    const end = said.findIndex((one) => (left -= Buffer.byteLength(one) + gap) < 0);
    return end < 0 ? said : said.slice(0, end);
  };
  const bound = fits(guards, 1);
  const shown = bound.length < guards.length ? [] : fits([...once.values()], 2);
  if (!more && (bound.length < guards.length || shown.length < new Set(rules.map(oneTongue).map(plain)).size)) return restNotice(count, { guards, rules, names }, max, OLDER);
  return noticeOf(count, bound, shown, more);
}

function shortNotice(notice: string, max: number): string {
  const [, guards, count, names] = NOTICE.exec(notice) ?? [];
  return count ? restNotice(Number(count), { guards: guards!.split("\n").filter(Boolean), names: names?.split(", ") ?? [] }, max, notice.includes(OLDER) ? OLDER : "") : notice;
}

/** By the person's own words; those of the question are the bot's. */
export const bindsInWords = ({ picked, tweaks }: PickEntry) => RULE.test([picked, ...tweaks.map(({ said }) => said)].join("\n"));

/** What a label said of a choice. firm: 0 for one subject, 1 for a rule, 2 for a guard; ended: a later answer took its place. */
export type Said = { name: string; firm: number; ended?: boolean };

/** What leaves the front so that it stays within its size, and what is cut. Only the files decide, never the day, so both PCs show the same. */
export function givesWay(text: string, said: ReadonlyMap<string, Said>, lying: ReadonlySet<string>): { ids: string[]; notice: string; cuts: Map<string, string> } | undefined {
  const { entries, picks } = promptTimeline(text);
  const at = new Map(picks.map((entry) => [entry, touchedAt(entry)]));
  const newest = picks.filter((entry) => !lying.has(entry.id) && !onceOnly(entry)).reverse().sort((a, b) => at.get(b)! - at.get(a)!);
  const lines = new Map(newest.map((entry) => [entry, shownChoice(entry, at.get(newest[0]!)!)]));
  const bytes = new Map([...lines].map(([entry, line]) => [entry, Buffer.byteLength(line) + 1]));
  const goals = goalsBlock(entries, false);
  let room = REST.bytes - Buffer.byteLength(goals ? `${goals}\n\n${HEADER}` : HEADER);
  for (const size of bytes.values()) room -= size;
  if (room >= 0) return;
  const sentence = Buffer.byteLength(noticeOf(99_999, [], [], GUARDS + OLDER));
  // the sorting goes from the oldest on, so until it is near the newest only settled ones leave
  const waits = newest.findIndex(({ id }) => said.has(id)) >= REST.newest;
  const order = newest.slice(REST.newest).filter(({ id }) => said.has(id) && !(waits && said.get(id)!.firm)).reverse().map((entry) => ({ entry, ...said.get(entry.id)! }))
    .sort((a, b) => a.firm - b.firm || Number(b.ended ?? false) - Number(a.ended ?? false) || (a.firm && bytes.get(b.entry)! - bytes.get(a.entry)!));
  const start = room;
  const gone = new Map<PickEntry, Said>();
  const names = new Set<string>();
  let [listed, bound] = [0, 0];
  for (const { entry, ...one } of order) {
    // names of finished work hold no room against a rule: the search finds them
    if (room >= (gone.size ? sentence + Math.min(one.firm ? bound : listed, REST.names) : 0)) break;
    room += bytes.get(entry)!;
    gone.set(entry, one);
    if (one.firm === 2) bound += GUARD_BYTES;
    else if (!names.has(one.name)) listed += Buffer.byteLength(one.name) + 2;
    names.add(one.name);
  }
  if (room - start <= sentence) {
    gone.clear();
    room = start;
  }
  const cuts = new Map<string, string>();
  const long = newest.filter((entry, i) => !waits && !gone.has(entry) && bytes.get(entry)! > REST.line && (i < REST.newest || said.has(entry.id)));
  const need = (gone.size ? sentence : 0) - room;
  for (let most = REST.bytes / 8; need > 0 && long.length && most >= REST.line; most = most > REST.line && most / 2 < REST.line ? REST.line : most / 2) {
    for (const entry of long) if (bytes.get(entry)! > most) cuts.set(entry.id, cutLine(lines.get(entry)!, most - 1));
    if (long.reduce((sum, entry) => sum + Math.max(0, bytes.get(entry)! - most), 0) >= need) break;
  }
  for (const entry of long) if (cuts.has(entry.id)) room += bytes.get(entry)! - Buffer.byteLength(cuts.get(entry.id)!) - 1;
  if (!gone.size) return cuts.size ? { ids: [], notice: "", cuts } : undefined;
  // what still counts is named before what a later answer took the place of
  const away = [...newest.filter((entry) => gone.has(entry))].sort((a, b) => Number(gone.get(a)!.ended ?? false) - Number(gone.get(b)!.ended ?? false));
  const of = (firm: number) => away.filter((entry) => gone.get(entry)!.firm === firm);
  const guards = of(2).map((entry) => {
    const after = gone.get(entry)!.ended ? " (may have changed)" : "";
    const answer = [...entry.tweaks.slice(-1).map(({ said }) => said), entry.picked].join(", said after: ").replace(/\s+/g, " ");
    return `- ${headOf(entry.key.replace(/\s+/g, " "), GUARD_BYTES / 2)}: ${headOf(answer, GUARD_BYTES / 2 - 4 - after.length)}${after}`;
  });
  return { ids: [...gone.keys()].map(({ id }) => id), cuts, notice: restNotice(lying.size + away.length, { guards, rules: of(1).map((entry) => said.get(entry.id)!.name), names: of(0).map((entry) => said.get(entry.id)!.name) }, waits ? sentence + REST.names : Math.min(room, sentence + REST.names)) };
}

export const restLine = (count: number) => `\n[${count === 1 ? "1 older choice rests" : `${count} older choices rest`} in memory/${PICKS_FILE}. Search there before you say something was never decided.]`;

/** fades: the finished ones still in front, which make room before a rule does; cuts: the lines of those too long to stand whole. */
type Resting = ReadonlySet<string> & { notice?: string; fades?: ReadonlySet<string>; cuts?: ReadonlyMap<string, string> };
/** The prompt's open goals, then its current picks less the one-time yeses and the `resting` ids, newest first, within `max` estimated tokens (every pick in full by default): whole lines while every other key still fits, then the pick alone, then its key. Empty when there are none. */
export function picksBlock(text: string | null | undefined, max = Infinity, now = Date.now(), resting: Resting = new Set(), notesEnabled = true): string {
  if (!text) return "";
  if (max === Infinity || resting.notice === undefined) return blockOf(text, max, now, resting, notesEnabled);
  // in a small window the line must not cost a choice its place
  const whole = blockOf(text, max, now, new Set(), notesEnabled);
  const shown = (block: string, entries: readonly PickEntry[]) => {
    const lines = shownPicks(block);
    return entries.filter((entry) => pickShown(entry, lines));
  };
  const seen = shown(whole, readPicks(text).filter((entry) => !resting.has(entry.id)));
  return !resting.notice ? whole : [shortNotice(resting.notice, 700), shortNotice(resting.notice, 0)]
    .map((notice) => blockOf(text, Math.min(max, promptTokens(whole)), now, Object.assign(new Set(resting), { notice }), notesEnabled))
    .find((block) => promptTokens(block) <= promptTokens(whole) && shown(block, seen).length === seen.length) ?? whole;
}

function blockOf(text: string, max: number, now: number, resting: Resting, notesEnabled: boolean): string {
  const { entries, picks } = promptTimeline(text);
  const goals = goalsBlock(entries, max !== Infinity);
  // judged by the whole question: the shown line can drop it, and with it the word that makes a yes a decision
  const omit = new Set<string>();
  const current = picks.filter((entry) => {
    if (!onceOnly(entry)) return true;
    // With notes off, a finished approval still takes its old space in a bounded brief.
    if (notesEnabled || max === Infinity) return false;
    omit.add(entry.id);
    return true;
  });
  const live = current.filter((entry) => !resting.has(entry.id)).reverse().map((entry) => shownAsked(entry, now));
  const away = current.length - live.length;
  const left = away ? resting.notice ?? restLine(away) : "";
  if (!live.length) return [goals, left.trim()].filter(Boolean).join("\n\n");
  const head = goals ? `${goals}\n\n` : "";
  if (max === Infinity) return `${head}${[HEADER, ...live.map((entry) => resting.cuts?.get(entry.id) ?? pickLine(entry))].join("\n")}${left}`;
  const fits = max * UNITS_PER_TOKEN - units(left);
  const key = (entry: PickEntry) => units(entry.key);
  const join = units("; ");
  // what keyIndex would print for the listed keys plus the ones still ahead, kept as running sums
  let ahead = live.reduce((sum, entry) => sum + key(entry), 0);
  let listedUnits = 0;
  const lines = new Map<PickEntry, string>();
  let used = units(HEADER);
  const listed: PickEntry[] = [];
  const last = new Set(live.slice(REST.newest).filter(({ id }) => resting.fades?.has(id)));
  for (const [index, entry] of [...live.filter((each) => !last.has(each)), ...last].entries()) {
    ahead -= key(entry);
    const count = listed.length + live.length - index - 1;
    const rest = count ? units(KEYS_LEAD) + listedUnits + ahead + (count - 1) * join : 0;
    const cut = entry.asked ? { ...entry, asked: undefined } : entry;
    const bare = shortLine(cut);
    const options = entry.asked ? [pickLine(entry), pickLine(cut), shortLine(entry), bare] : [pickLine(entry), bare];
    const line = options.find((option) => used + units(`\n${option}`) + rest <= fits);
    // the newest pick always shows, its words if not its picture and tweaks
    if (line || !index) {
      const shown = `\n${line ?? bare}`;
      if (!omit.has(entry.id)) lines.set(entry, shown);
      used += units(shown);
    } else {
      listed.push(entry);
      listedUnits += key(entry);
    }
  }
  const out = HEADER + live.map((entry) => lines.get(entry) ?? "").join("") + keyIndex(listed, fits - used, KEYS_LEAD, omit);
  return out === HEADER ? [goals, left.trim()].filter(Boolean).join("\n\n") : `${head}${out}${left}`;
}

export function restSaves(text: string, now: number, ids: ReadonlySet<string>): boolean {
  return units(picksBlock(text, Infinity, now, ids)) < units(picksBlock(text, Infinity, now));
}

/** The file with replaced entries and one-time yeses blanked, so recall never finds an old pick and line numbers still match. */
export function currentOnly(text: string): string {
  const once = new Set(currentPicks(text).filter(onceOnly).map((entry) => entry.id));
  let blank = false;
  return text
    .split("\n")
    .map((line) => {
      const heading = ENTRY.exec(line.replace(/\r$/, ""));
      if (heading) blank = Boolean(heading[3]) || once.has(heading[1]!);
      else if (/^#{1,2}\s/.test(line)) blank = false;
      return blank ? "" : line;
    })
    .join("\n");
}
