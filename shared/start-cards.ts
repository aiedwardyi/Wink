export const appMakerLine = {
  en: "Look at just the file names on my desktop and in Downloads. Show me three app ideas I can tap here in chat, with a short reason for each. When I pick one, build it on one page, open it beside our chat and tell me one thing to try.",
  ko: "바탕 화면과 다운로드 폴더에 있는 파일 이름만 보고 저한테 맞는 앱 세 가지를 이 대화에서 누를 수 있게 보여 주세요. 각각 왜 좋은지도 짧게 알려 주세요. 고르면 한 페이지로 만들어 대화 옆에 열고, 해 볼 일 한 가지를 알려 주세요.",
};

export function duoLine(locale: "en" | "ko", lead: string, scout: string) {
  return locale === "ko"
    ? `@${scout} 게임 ‘별을 향해’를 해 보고 불편한 점 하나를 @${lead}에게 알려 주세요. @${lead} 고친 뒤 @${scout}에게 다시 해 달라고 해 주세요. 두 번만 해 주세요. 제가 새 게임을 열 때까지 하던 게임은 그대로 둬 주세요.`
    : `@${scout} play Star Hop. Tell @${lead} one thing that got in your way. @${lead} fix it and ask @${scout} to try again. Do this twice. Let me keep playing until I open the new game.`;
}

const prefix = "app-maker-";
export const appMakerId = () => prefix + crypto.randomUUID();

export function isAppMakerSend(line: { text?: string; sendId?: string }) {
  return line.sendId?.startsWith(prefix) === true && (line.text === appMakerLine.en || line.text === appMakerLine.ko);
}
