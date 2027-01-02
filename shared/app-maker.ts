// The start page's lines that go to the bot. The chat keeps what the person said; what Wink adds goes to the bot alone, with the turn that needs it.
import { isVoiceLine, type CallTag } from "./live-call.ts";
import { fileTarget } from "./markdown-file-target.ts";
import { markdownPictureTargets } from "./markdown-pictures.ts";
import { asksOrAnswers, isAskUserCard, scanQuestion, shownAnswer } from "./open-question.ts";
import { pathRows } from "./path-rows.ts";
import { onlyLooks } from "./tool-verb.ts";

/** What "Make me something." stands for, and what older windows still send as the person's own line. */
export const appMakerLine = {
  en: "Look at just the file names on my desktop and in Downloads. Show me three app ideas I can tap here in chat, with a short reason for each. When I pick one, build it on one page, open it beside our chat and tell me one thing to try.",
  ko: "바탕 화면과 다운로드 폴더에 있는 파일 이름만 보고 저한테 맞는 앱 세 가지를 이 대화에서 누를 수 있게 보여 주세요. 각각 왜 좋은지도 짧게 알려 주세요. 고르면 한 페이지로 만들어 대화 옆에 열고, 해 볼 일 한 가지를 알려 주세요.",
};
export const makeLine = { en: "Make me something.", ko: "뭐 하나 만들어 주세요." };
export const fetchLine = { en: "Get files from my PC.", ko: "PC 파일 보내 주세요." };

/** Asked under a start line before the bot works. Only 1.0.367 asked about the names; its first choice is the yes. */
export const startQuestions = {
  en: {
    names: { note: "Desktop and Downloads. I open nothing.", options: ["Look at the names", "Ideas without files"] },
    file: { title: "Which one?", note: "The newest on your desktop." },
  },
  ko: {
    names: { note: "바탕 화면이랑 다운로드 폴더요. 열어 보진 않아요.", options: ["네, 이름만 보세요", "파일 없이 할래요"] },
    file: { title: "어떤 파일을 보내 드릴까요?", note: "바탕 화면에 최근에 넣은 파일이에요." },
  },
};

export const asksNames = (card?: { options: readonly string[] }) => Object.values(startQuestions).some(({ names }) => names.options[0] === card?.options[0]);

type Line = { text?: string; sendId?: string };
const send = (prefix: string, ...words: { en: string; ko: string }[]) => ({
  id: (from: "" | "phone-" | "scan-" = "") => prefix + from + crypto.randomUUID(),
  is: (line: Line) => line.sendId?.startsWith(prefix) === true && words.some(({ en, ko }) => line.text === en || line.text === ko),
});
const maker = send("app-maker-", makeLine, appMakerLine);
const fetcher = send("fetch-file-", fetchLine);

export const appMakerId = maker.id;
export const isAppMakerSend = maker.is;
export const isScanMake = (line?: Line) => Boolean(line && isAppMakerSend(line) && line.sendId!.startsWith("app-maker-scan-"));
/** A piece for their business, not an app: the bot is told to put these words in its label. */
export const isBusinessPiece = (label?: string) => /\bpitch\b|\bcompany page\b|제안서|회사\s*소개/i.test(label ?? "");

/** The label alone decides that an idea is the finished universe, and its language. */
export const universeLanguage = (label?: string) => label === "A universe" ? "en" : label === "나만의 우주" ? "ko" : undefined;
/** A universe Wink laid in a bot's folder. */
export const isUniversePage = (path: string) => /[\\/]workspaces[\\/][^\\/]+[\\/]universe-[0-9a-f]{8}\.html$/.test(path);

type Row = Line & { id: string; role: string; parentId?: string | null; turnLineId?: string; answersCard?: string; call?: CallTag; card?: { options: readonly string[]; answerText?: string } };
/** The typed line their newest answer, or `said`, goes back to card by card, whatever was typed beside them. `back` is newest first and read no further. */
export function orderOf<T extends Row>(back: Iterable<T>, said?: T) {
  let [card, first] = [said?.answersCard, undefined as T | undefined];
  let line: T | undefined;
  let parent: string | null | undefined;
  let missing = 0;
  const [answers, since] = [said ? [said] : [], [] as T[]];
  for (const row of back) {
    since.push(row);
    // Both screens can answer one card: the first answer counts.
    if (card && row.answersCard === card) answers[answers.length - 1] = row.id === said?.id ? said : row;
    if (card) {
      if (row.id === card) [card, first, parent, missing] = [undefined, row, row.turnLineId ?? row.parentId, 0];
      // A page preview can have the pick without its card. A card we do find always wins.
      else if (!said && !missing && isAppMakerSend(row)) missing = since.length;
      continue;
    }
    if (parent && row.id !== parent) continue;
    if (parent) parent = row.turnLineId ?? row.parentId;
    if (row.role !== "user" || isVoiceLine(row) || row.id === said?.id) continue;
    if (!row.answersCard) {
      line = row;
      break;
    }
    [card] = [row.answersCard, answers.push(row)];
  }
  if (missing) {
    since.length = missing;
    line = since.at(-1);
  }
  return { line, answers, first, since: since.reverse() };
}
/** The open card under a start line that has these typed words as a label: a screen where nothing was started names no card. */
export function typedPick(text: string, rows: readonly Parameters<typeof isAskUserCard>[0][], back: () => Iterable<Row>) {
  if (!pathRows(rows, isAskUserCard).some(({ card }) => card?.options?.includes(text))) return;
  const newest = scanQuestion(pathRows(rows, asksOrAnswers));
  const id = newest?.card?.options?.includes(text) ? newest.id : undefined;
  return id && isAppMakerSend(orderOf(back(), { id: "", role: "user", answersCard: id }).line ?? {}) ? id : undefined;
}
/** Words under the ideas after the scan that can mean the business piece: its label, or any words that are no label. The bot tells which. */
export function picksPiece<T extends Row & { kind: string }>(rows: readonly T[], said?: T) {
  const { line, answers: [pick] } = orderOf(rows.toReversed(), said);
  const options = isScanMake(line) ? rows.find((row) => row.id === pick?.answersCard)?.card?.options : undefined;
  return Boolean(options?.some(isBusinessPiece) && !options.some((option) => option === shownAnswer(pick!).trim() && !isBusinessPiece(option)));
}

/** The first idea picked under the start line their newest words go back to: the answer's row, or the card that holds it. None once it was stopped or failed. */
export function appMakerPick<T extends Row & { stopped?: boolean; tool?: { name: string } }>(rows: readonly T[]): T | undefined {
  const { line, since } = orderOf(rows.toReversed());
  if (!line || !isAppMakerSend(line)) return;
  const names = since.find((row) => asksNames(row.card))?.id;
  const pick = since.findIndex((row) => row.card?.answerText || (row.answersCard && row.answersCard !== names));
  return since.slice(pick).some((row) => row.stopped || /^error\b/.test(row.tool?.name ?? "")) ? undefined : since[pick];
}
const isPage = (path?: string | null) => /\.html?$/i.test(path ?? "");
/** The pages the bot handed over, one a reply. None while it only looked. Short names count only with a `folder`; any will do to tell that a page stands. */
export function madePages(rows: readonly (Row & { kind: string; stopped?: boolean; replySource?: string; tool?: { name: string; ok?: boolean; writes?: readonly string[] } })[], folder?: string | null) {
  let wrote: string | undefined;
  let made: boolean | undefined;
  return rows.flatMap((reply) => {
    // Wink made the universe itself, so a look at it is no sign of an older page.
    if (universeLanguage(reply.card?.answerText ?? (reply.answersCard && shownAnswer(reply)))) made = true;
    if (reply.tool) made ||= !onlyLooks(reply.tool.name);
    if (reply.tool?.ok && reply.tool.name === "Write") wrote ??= reply.tool.writes?.find(isPage);
    if (made === false || reply.role !== "bot" || reply.kind !== "text" || !reply.text || reply.stopped || reply.replySource === "partial_answer") return [];
    const links = markdownPictureTargets(reply.text).map(({ href, image }) => image ? "web" : fileTarget(href, folder, true));
    // An engine's short version of a line can leave its link out.
    const path = links.map((to) => to === "web" ? null : to.path).find(isPage) ?? (reply.replySource === "summary" ? wrote : undefined);
    return path ? [{ id: reply.id, path }] : [];
  });
}
export const isMakeLine = (line: Line) => isAppMakerSend(line) && (line.text === makeLine.en || line.text === makeLine.ko);
export const fetchFileId = fetcher.id;
export const isFetchLine = fetcher.is;
