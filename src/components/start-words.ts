import type { LocaleId } from "@/lib/i18n";
import type { StartLine } from "@/lib/start-flow";
import { duoPlayer } from "../../shared/start-cards";
import { withParticle } from "./start-signs";

type Said = { line: string; see: string };
type Words = {
  title: string;
  lines: Record<StartLine | "fetch" | "photo", Said>;
  start: string;
  goOn: string;
  menu: string;
  close: string;
  addPhoto: string;
  /** What the pictures in the glass show. */
  cafe: string;
  paper: string;
  /** The card a line leads to: what it asks, and its one button. */
  steps: Record<"fetch" | "phone" | "friend" | "duo" | "model" | "point" | "photo" | "ai", { title: string; note?: string; go?: string; open?: string }>;
  /** A phone straight from the scan is asked this; the PC sends its person there. */
  landed: { title: string; pc: string };
  /** The code to scan: what the card says while it stands, ran out, was used. */
  code: Record<"scan" | "expired" | "phoneIn" | "digits" | "once" | "left" | "nobody" | "fresh" | "cancel" | "isIn", string>;
  /** {0} is the AI. */
  signIn: { ask: string; allow: string; cancel: string; away: string; awayNote: string };
};

const en = (player: string): Words => ({
  title: "Say one. I'll do it.",
  lines: {
    build: { line: "Make me something.", see: "A small app, built while you watch." },
    phone: { line: "Use Wink on my phone.", see: "Scan a code, this chat opens there." },
    fetch: { line: "Get files from my PC.", see: "I fetch a file from your desktop." },
    friend: { line: "Start multiplayer.", see: "Send a link, your friend joins us here." },
    duo: { line: "Watch two bots team up.", see: `${player} plays, I repair the game live.` },
    model: { line: "Switch AI model.", see: "Same chat, five AIs to choose from." },
    point: { line: "Screenshot and ask.", see: "One hotkey, no switching windows." },
    photo: { line: "Ask about a photo.", see: "Show me one from your phone." },
  },
  start: "Start",
  goOn: "Continue",
  menu: "Menu",
  close: "Close",
  addPhoto: "Add a photo",
  cafe: "Harbor Cafe",
  paper: "The Harbor Post",
  steps: {
    phone: { title: "Open this chat on your phone.", note: "One code lets one phone in.", go: "Show the code" },
    fetch: { title: "Your PC is listening." },
    friend: { title: "One link brings a friend in here.", note: "Share only with someone you trust.", go: "Make an invite link", open: "Open the room" },
    duo: { title: `${player} plays, I repair.`, go: `Bring ${player} in`, open: "Open the room" },
    model: { title: "Same chat, another AI. Pick one?", go: "Pick another AI" },
    point: { title: "I step aside. You point.", note: "Alt + right-click →\nAsk anything + press Enter", go: "Point at something" },
    photo: { title: "Show me a picture.", go: "Choose a photo" },
    ai: { title: "Which AI do you use?" },
  },
  landed: { title: "I'm on your PC now. May I look at the file names?", pc: "Look at your phone." },
  code: { scan: "Scan with your phone.", expired: "This code ran out.", phoneIn: "One chat, both screens.", digits: "Or enter these digits", once: "One use", left: "left", nobody: "No phone yet", fresh: "New code", cancel: "Cancel", isIn: "Your phone is in." },
  signIn: { ask: "Use your {0} plan in Wink?", allow: "Allow", cancel: "Cancel", away: "Sign in to {0} on your PC.", awayNote: "Then I go on right here." },
});

const ko = (player: string): Words => ({
  title: "말만 하세요. 제가 할게요.",
  lines: {
    build: { line: "뭐 하나 만들어 주세요.", see: "작은 앱을 눈앞에서 만들어 드려요." },
    phone: { line: "폰에서도 Wink 쓸래요.", see: "코드를 찍으면 이 대화가 폰에서 열려요." },
    fetch: { line: "PC 파일 보내 주세요.", see: "PC 바탕 화면에 있는 파일을 가져와요." },
    friend: { line: "멀티플레이 시작해요.", see: "링크를 보내면 친구가 여기로 들어와요." },
    duo: { line: "봇 둘이 같이 일하는 거 볼래요.", see: `${withParticle(player, "은", "는")} 게임하고, 저는 바로 고쳐요.` },
    model: { line: "AI 모델 바꿀래요.", see: "대화는 그대로, AI는 다섯 중에 골라요." },
    point: { line: "화면 찍어서 물어볼래요.", see: "단축키 하나로, 창을 바꿀 필요 없어요." },
    photo: { line: "사진 보고 답해 주세요.", see: "폰에 있는 사진을 보여 주세요." },
  },
  start: "시작",
  goOn: "이어서",
  menu: "메뉴",
  close: "닫기",
  addPhoto: "사진 추가",
  cafe: "하버 카페",
  paper: "하버 신문",
  steps: {
    phone: { title: "이 대화를 폰에서도 열어요.", note: "코드 하나로 폰 한 대만 연결돼요.", go: "코드 보기" },
    fetch: { title: "PC랑 연결돼 있어요." },
    friend: { title: "링크 하나면 친구가 여기로 와요.", note: "믿는 사람에게만 보내 주세요.", go: "초대 링크 만들기", open: "방 열기" },
    duo: { title: `${withParticle(player, "은", "는")} 게임하고, 저는 고칠게요.`, go: `${player} 부르기`, open: "방 열기" },
    model: { title: "대화는 그대로, AI만 바꿔요. 골라 볼까요?", go: "다른 AI 고르기" },
    point: { title: "저는 비켜 있을게요. 가리켜 보세요.", note: "Alt + 오른쪽 클릭 →\n아무거나 물어보고 Enter", go: "가리켜 보기" },
    photo: { title: "사진을 하나 보여 주세요.", go: "사진 고르기" },
    ai: { title: "쓰시는 AI를 골라 주세요." },
  },
  landed: { title: "저 지금 PC에 있어요. 파일 이름만 봐도 될까요?", pc: "이제 폰을 봐 주세요." },
  code: { scan: "폰 카메라로 찍어 주세요.", expired: "코드 시간이 다 됐어요.", phoneIn: "대화는 하나, 화면은 둘이에요.", digits: "번호를 입력해도 돼요", once: "한 번만 사용", left: "남음", nobody: "아직 폰이 없어요", fresh: "새 코드", cancel: "취소", isIn: "폰이 연결됐어요." },
  signIn: { ask: "Wink에서 {0} 요금제를 쓸까요?", allow: "허용", cancel: "취소", away: "PC에서 {0}에 로그인해 주세요.", awayNote: "그러면 여기서 바로 이어서 할게요." },
});

/** `player` is what the second bot will be called. */
export const startWords = (locale: LocaleId, player: string = duoPlayer[locale]) => (locale === "ko" ? ko : en)(player);
