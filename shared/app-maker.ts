// The start page's lines that go to the bot. The chat keeps what the person said; what Wink adds goes to the bot alone, with the turn that needs it.
import { isVoiceLine, type CallTag } from "./live-call.ts";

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
  id: () => prefix + crypto.randomUUID(),
  is: (line: Line) => line.sendId?.startsWith(prefix) === true && words.some(({ en, ko }) => line.text === en || line.text === ko),
});
const maker = send("app-maker-", makeLine, appMakerLine);
const fetcher = send("fetch-file-", fetchLine);

export const appMakerId = maker.id;
export const isAppMakerSend = maker.is;

/** The first idea picked since the newest typed line, a start line: the answer's row, or the card that holds it. None once it was stopped or failed. */
export function appMakerPick<T extends Line & { id: string; role: string; answersCard?: string; stopped?: boolean; call?: CallTag; card?: { options: readonly string[]; answerText?: string }; tool?: { name: string } }>(rows: readonly T[]): T | undefined {
  const since = rows.slice(rows.findLastIndex((row) => row.role === "user" && !row.answersCard && !isVoiceLine(row)));
  if (!since[0] || !isAppMakerSend(since[0])) return;
  const names = since.find((row) => asksNames(row.card))?.id;
  const pick = since.findIndex((row) => row.card?.answerText || (row.answersCard && row.answersCard !== names));
  return since.slice(pick).some((row) => row.stopped || /^error\b/.test(row.tool?.name ?? "")) ? undefined : since[pick];
}
export const isMakeLine = (line: Line) => isAppMakerSend(line) && (line.text === makeLine.en || line.text === makeLine.ko);
export const fetchFileId = fetcher.id;
export const isFetchLine = fetcher.is;
