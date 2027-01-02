import { isAskUserCard } from "@/lib/open-question";
import type { LocaleId } from "@/lib/i18n";
import { isStart, phoneOrdered, startRows, type StartFlow, type StartSign } from "@/lib/start-flow";
import type { Bot, Message } from "@/state/store";
import { asksNames, madePages } from "../../shared/app-maker";
import { chatOptionChoices } from "../../shared/chat-options";
import { wasTyped } from "../../shared/live-call";
import { isOpenRequest } from "../../shared/open-question";
import { duoPlayer } from "../../shared/start-cards";

/** `n`: it happens by itself. `y`: it is the person's turn. */
const SIGNS = {
  n_here: ["{bot} is here", "{bot가} 여기 있어요"],
  n_think: ["{bot} is thinking", "{bot가} 생각하고 있어요"],
  n_names: ["{bot} is reading the names", "{bot가} 이름을 보고 있어요"],
  n_build: ["{bot} is building it", "{bot가} 만들고 있어요"],
  n_fetch: ["{bot} fetches your file", "{bot가} 파일을 가져와요"],
  n_look: ["{bot} is looking", "{bot가} 보고 있어요"],
  n_phone: ["Your phone is in", "폰이 들어왔어요"],
  n_friend: ["Your friend is here", "친구가 들어왔어요"],
  n_play: ["{scout} plays, {bot} watches", "{scout가} 게임하고 있어요"],
  n_fix: ["{bot} is fixing it", "{bot가} 고치고 있어요"],
  n_install: ["It is being installed", "설치하고 있어요"],
  y_ans: ["Your turn: answer {bot}", "{bot}에게 답해 주세요"],
  y_idea: ["Your turn: pick an idea", "하나 골라 주세요"],
  y_one: ["Your turn: pick one", "하나 골라 주세요"],
  y_allow: ["Your turn: yes or no?", "허용할지 골라 주세요"],
  y_scan: ["Your turn: scan the code", "코드를 찍어 보세요"],
  y_new: ["Your turn: a new code", "새 코드를 받아 보세요"],
  y_copy: ["Your turn: send the link", "링크를 친구에게 보내 보세요"],
  y_play: ["Your turn: play it yourself", "직접 해 보세요"],
  y_dial: ["Your turn: pick an AI", "AI를 골라 보세요"],
  y_browser: ["Your turn: finish signing in", "로그인을 마쳐 주세요"],
  y_pc: ["Your turn: sign in on your PC", "PC에서 로그인해 주세요"],
  y_install: ["Your turn: install it", "먼저 설치해 주세요"],
  y_point: ["Your turn: point at something", "아무거나 가리켜 보세요"],
  y_photo: ["Your turn: choose a photo", "사진을 골라 보세요"],
  y_send: ["Your turn: send the question", "질문을 보내 보세요"],
  y_more: ["Ask more, or go back", "더 묻거나 돌아가 보세요"],
  y_next: ["Done. What comes next?", "다 됐어요. 다음은요?"],
  y_again: ["It stopped. Try once more", "멈췄어요. 한 번 더 해 보세요"],
  y_say: ["Your turn: say anything", "아무 말이나 해 보세요"],
} as const;
export type Sign = keyof typeof SIGNS;

/** 이 or 은 after a last consonant, 가 or 는 after a vowel; Latin names go by how they are read. */
export function withParticle(name: string, closed: "이" | "은", open: "가" | "는") {
  const last = name.trim().normalize("NFC").at(-1) ?? "";
  const code = last.charCodeAt(0) - 0xac00;
  return name + ((code >= 0 && code < 11172 ? code % 28 > 0 : /[lmn136780]/i.test(last)) ? closed : open);
}

export function signWords(sign: Sign, locale: LocaleId, bot: string, scout: string = duoPlayer[locale === "ko" ? "ko" : "en"]) {
  return SIGNS[sign][locale === "ko" ? 1 : 0]
    .replace("{bot가}", () => withParticle(bot, "이", "가")).replace("{scout가}", () => withParticle(scout, "이", "가")).replace("{bot}", () => bot).replace("{scout}", () => scout);
}

export type StartScene = {
  flow: StartFlow;
  /** The chat's shown rows, oldest first. */
  rows: readonly Message[];
  busy: boolean;
  /** The line's phone words stand: files instead of a code, a photo instead of pointing. */
  handheld: boolean;
  /** Of the room it opened: the player is at it, a guest is in. */
  scoutBusy?: boolean;
  friendIn?: boolean;
  /** Its guest link stands. */
  linked?: boolean;
  /** The dial was turned since the start. */
  turned?: boolean;
};

export const modelOf = ({ modelSelection, modelTaken: { instanceId, model } = modelSelection }: Pick<Bot, "modelSelection" | "modelTaken">) => `${instanceId} ${model}`;

export const IDEAS_ONLY = "app-maker-ideas-";
/** Lines the person wrote themselves since the last start: no tap on an answer, not the start's own words. */
export function ownLines(rows: readonly Message[], flow: StartFlow) {
  if (!flow.written) return 0;
  return rows.filter((row) => row.sendId && flow.written?.includes(row.sendId) && !row.placeholder && wasTyped(row) && !row.answersCard && !(flow.line === "duo" && row.pasted)).length;
}

const PICTURE = /<attached-image |<attached-file [^>]*(?:\.(?:png|jpe?g|webp|gif|hei[cf]|avif|bmp|tiff?)"| type="image\/)/i;
export const showsPicture = (row: Message) => row.role === "user" && PICTURE.test(row.text ?? "");
const failed = (row: Message) => row.kind === "activity" && row.tool?.name.startsWith("error") === true;
/** Rows that say nothing to the person and want nothing from them. */
const QUIET = new Set<Message["kind"]>(["activity", "note", "launch", "screen", "routine.run", "compaction"]);
const lastWord = (since: readonly Message[]) => since.findLast((row) => row.role === "bot" && (!QUIET.has(row.kind) || failed(row)));
/** The bot's last word is an error: the bar says to try once more. */
export function brokeOff(since: readonly Message[]) {
  const last = lastWord(since.slice(since.findLastIndex((row) => row.role === "user") + 1));
  return Boolean(last && failed(last));
}
/** Something newer than a line's opening was said, so that opening never goes out again. A tap on what Make or Fetch asks is no news. */
export function saidMore(since: readonly Message[]) {
  const said = since.filter((row) => row.role === "user");
  return said.some((row) => !isStart(row) && !(row.answersCard && isStart(said[0])) && !(row.pasted?.[0]?.[1] === 0 && row.text === said[0].text));
}

/** No AI answers yet, so nothing else can happen. */
const SIGN_IN: Partial<Record<StartSign, Sign>> = { ai: "y_dial", allow: "y_allow", browser: "y_browser", atPc: "y_pc", install: "y_install", installing: "n_install" };
const TOLD: Partial<Record<StartSign, Sign>> = { scan: "y_scan", expired: "y_new", phoneIn: "n_phone", send: "y_send", stopped: "y_again" };

/** The line that is told: what the phone orders takes over from the code that brought it. */
export const toldLine = (flow: StartFlow, rows: readonly Message[], handheld: boolean) => !handheld && phoneOrdered(flow, rows) ? "build" : flow.line;

function asksForAnswer(text: string) {
  const question = text.trimEnd().replace(/(?:\([^()\n]+\)|(?:just|please) (?:say|reply|answer)\b[^?!.\n]+[.!]?)$/i, "");
  return /(?:[?？]|까요)[\s*_"'”’」』\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D]*$/u.test(question) ||
    Boolean(chatOptionChoices(text.replaceAll("？", "?")));
}

/** What really happens now, or what the person can do now. */
export function startSign({ flow, rows, busy, handheld, scoutBusy, friendIn, linked, turned }: StartScene): Sign {
  const { sign } = flow;
  const since = startRows(flow, rows);
  const line = toldLine(flow, rows, handheld);
  const answers = since.filter((row) => row.role === "user" && row.answersCard);
  const last = lastWord(since);
  const fetches = handheld && line === "phone";
  const looks = line === "point";
  const unseen = looks && !since.some(showsPicture);
  const waits = !(line && flow.done.includes(line)) && (line === "phone" ? !handheld && sign !== "phoneIn" : line === "friend" || line === "model" && !turned);
  const requests = since.filter(isOpenRequest);
  // Only an approval names a tool; the AI's own question carries a request too.
  if (requests.some((row) => row.card?.tool)) return "y_allow";
  const signIn = sign && SIGN_IN[sign];
  if (signIn && !busy && (!last || failed(last))) return signIn;
  if (line === "phone" && !handheld && sign && TOLD[sign] && !ownLines(rows, flow)) return TOLD[sign];
  const asked = requests.at(-1) ?? last;
  if (asked && asked.kind !== "text" && !failed(asked) && !asked.card?.answered && !asked.card?.dismissed && !answers.some((row) => row.answersCard === asked.id)) {
    if (fetches) return "y_one";
    return line === "build" && asked.card?.options?.length && (requests.length || isAskUserCard(asked) && !asksNames(asked.card)) ? "y_idea" : "y_ans";
  }
  if (busy) {
    if (line === "duo") return scoutBusy ? "n_play" : "n_fix";
    if (fetches) return "n_fetch";
    if (looks && !unseen) return "n_look";
    if (line !== "build" || ownLines(rows, flow)) return "n_think";
    if (since.some((row) => row.card?.requestId && !row.card.tool && row.card.answered && !row.card.dismissed)) return "n_build";
    const given = answers.at(-1);
    const names = since.find((row) => row.id === given?.answersCard)?.card;
    if (given && !asksNames(names)) return "n_build";
    if (!given) return since.some((row) => row.sendId?.startsWith(IDEAS_ONLY)) ? "n_think" : "n_names";
    return given.text === names?.options[0] ? "n_names" : "n_think";
  }
  if (last && failed(last)) return "y_again";
  if (last?.stopped || last && last.kind !== "text") return "y_say";
  if (friendIn) return "n_friend";
  if (last && !waits && !unseen) {
    if (line === "duo") return "y_play";
    if (line === "build" && !madePages(since, "/").length) return asksForAnswer(last.text ?? "") ? "y_ans" : "y_say";
    return looks ? "y_more" : "y_next";
  }
  const told = sign && TOLD[sign];
  if (told) return told;
  if (line === "model") return turned ? "y_next" : "y_dial";
  if (unseen) return handheld ? "y_photo" : "y_point";
  if (line === "friend" && linked) return "y_copy";
  if (line === "duo" && flow.room) return "y_play";
  return "n_here";
}

const FINISHED = new Set<Sign>(["y_next", "y_more", "y_play", "n_phone", "n_friend"]);
export const finished = (sign: Sign) => FINISHED.has(sign);
