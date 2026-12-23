// Packaged-system copy and native dialogs. The renderer has its own catalog;
// this module only needs the strings the main process paints before (or
// without) the React tree. Preference is stored in userData so an explicit
// Settings choice survives the boot-failure page.
import fs from "node:fs";
import path from "node:path";

export const LOCALE_PREFERENCES = ["system", "en", "ko"];
export const DEFAULT_PREFERENCE = "system";

/** An app opened from Finder or the Dock inherits no locale, and shells then show Korean and accents as codes. LANG would also translate git's messages, which are read in English. */
export function utf8Locale(env, platform = process.platform) {
  return platform !== "darwin" || env.LANG || env.LC_ALL || env.LC_CTYPE ? {} : { LC_CTYPE: "en_US.UTF-8" };
}

const en = {
  "settings.startFresh.error": "Could not start fresh. Your data is unchanged.",
  "settings.startFresh.recoveryError": "Could not finish reset recovery. Your backup is safe.",
  "packaged.bootTitle": "Wink couldn't start",
  "packaged.bootPorts": "Another program is using the spot Wink needs to start. Close any other copy of Wink, then open Wink again.",
  "packaged.bootTimeout": "Wink took too long to start. Quit Wink and open it again.",
  "packaged.bootCheckLog": "If this keeps happening, the Details below can help someone fix it.",
  "packaged.bootDetails": "Details",
  "packaged.connecting": "Connecting to the bot server…",
  "packaged.updating": "Updating Wink. It reopens in a moment.",
  "packaged.restarting": "Wink hit a snag and is restarting. This takes a moment…",
  "packaged.bootStopped": "Wink keeps stopping while it starts. Quit Wink and open it again.",
  "packaged.chooseFolder": "Choose project folder",
  "packaged.exportDiagnostics": "Export diagnostics",
  "packaged.deviceLinkHelp": "On {name}, open Settings > Devices and click Copy Link. Paste it here once.",
  "packaged.deviceLinkSubmit": "Open",
  "packaged.deviceLinkInvalid": "That link isn't for this PC. Copy the link again on the other PC.",
  "packaged.deviceUnreachable": "Can't reach {name} right now",
  "packaged.deviceUnreachableHelp": "Check that it's on and Tailscale is connected.",
  "packaged.deviceRelayUnreachableHelp": "Check that it's on and connected to the internet.",
  "packaged.deviceRetry": "Retry",
  "packaged.deviceConnecting": "Connecting to {name}",
  "packaged.deviceFileFailed": "Couldn't bring that file over from the other PC. Check that it's on, then try again.",
  "packaged.deviceTabOpen": "Wink is open.",
  "packaged.deviceTabClose": "You can close this tab.",
  "google.signedIn": "You're signed in",
  "google.signedInHint": "You can close this tab and go back to Wink.",
  "google.openingDashboard": "Opening your Wink dashboard...",
  "google.openDashboard": "Open dashboard",
  "google.notCompleted": "Sign-in wasn't completed",
  "google.notCompletedHint": "You can close this tab and try again in Wink.",
  "google.failed": "Sign-in didn't finish",
  "google.failedHint": "Go back to Wink and try again.",
  "native.copyLink": "Copy Link",
  "native.copyImage": "Copy Image",
  "native.saveImage": "Save Image As…",
  "native.showInFolder": "Show in folder",
  "native.saveCopy": "Save a copy…",
  "native.saveCopyFailed": "The copy wasn't saved",
  "native.saveCopyFailedBody": "Wink couldn't save the copy there. You can pick another folder and try again.",
  "native.copyPath": "Copy path",
  "native.undo": "Undo",
  "native.redo": "Redo",
  "native.cut": "Cut",
  "native.copy": "Copy",
  "native.paste": "Paste",
  "native.pasteMatch": "Paste and Match Style",
  "native.selectAll": "Select All",
  "close.title": "Close Wink?",
  "close.confirm": "Close",
  "close.cancel": "Cancel",
  "close.workerOne": "A worker is still running. Closing Wink stops it.",
  "close.workerMany": "{count} workers are still running. Closing Wink stops them.",
  "close.bot": "A bot is still replying. Closing Wink stops it.",
  "close.both": "Work is still running. Closing Wink stops it.",
  "update.ready": "Wink {version} is ready.",
  "update.restartDetail": "Restarting closes every pane.",
  "update.workersKeep": "Workers keep running.",
  "update.restartNow": "Restart now",
  "update.later": "Later",
  "update.backToStable": "Back to stable release",
  "install.installing": "Installing {name}. This can take 1-2 minutes...",
  "install.installingWithGit": "Installing {name}. It needs Git first: one admin popup, about 5 minutes...",
  "install.theEngine": "the engine",
  "install.gitFailed": "Git wasn't installed. Chat works fine without it; it's only needed for coding projects. Press G to try again.",
  "install.pathAdded": "Done: Wink added {folder} to your PATH.",
  "install.nodeFailed": "A helper Wink needs (Node.js) didn't install. You can get it from https://nodejs.org, then try again in Wink.",
  "install.failed": "Installing didn't finish. You can try again in Wink. The text above shows what happened.",
  "install.driveFull": "Your drive is full. Free up some space, then try again. Wink Settings > Storage",
};

const ko = {
  "settings.startFresh.error": "처음부터 다시 시작하지 못했어요. 데이터는 그대로예요.",
  "settings.startFresh.recoveryError": "초기화 복구를 마치지 못했어요. 백업은 안전해요.",
  "packaged.bootTitle": "Wink를 시작하지 못했어요",
  "packaged.bootPorts": "Wink가 시작할 자리를 다른 프로그램이 쓰고 있어요. 다른 Wink를 닫고 Wink를 다시 열어 주세요.",
  "packaged.bootTimeout": "Wink가 시작하는 데 너무 오래 걸렸어요. Wink를 종료한 뒤 다시 열어 주세요.",
  "packaged.bootCheckLog": "계속 이렇다면 아래 자세히 내용을 도와줄 분께 보여 주세요.",
  "packaged.bootDetails": "자세히",
  "packaged.connecting": "봇 서버에 연결하는 중…",
  "packaged.updating": "Wink를 업데이트하는 중입니다. 잠시 후 다시 열립니다.",
  "packaged.restarting": "Wink가 잠시 멈춰서 다시 시작하는 중이에요…",
  "packaged.bootStopped": "Wink가 시작하다가 계속 멈춰요. Wink를 종료한 뒤 다시 열어 주세요.",
  "packaged.chooseFolder": "프로젝트 폴더 선택",
  "packaged.exportDiagnostics": "진단 내보내기",
  "packaged.deviceLinkHelp": "{name}에서 설정 > 기기를 열고 링크 복사를 누르세요. 여기에 한 번만 붙여넣으면 됩니다.",
  "packaged.deviceLinkSubmit": "열기",
  "packaged.deviceLinkInvalid": "이 PC용 링크가 아니에요. 다른 PC에서 링크를 다시 복사해 주세요.",
  "packaged.deviceUnreachable": "지금은 {name}에 연결할 수 없어요",
  "packaged.deviceUnreachableHelp": "켜져 있고 Tailscale이 연결돼 있는지 확인해 주세요.",
  "packaged.deviceRelayUnreachableHelp": "켜져 있고 인터넷에 연결돼 있는지 확인해 주세요.",
  "packaged.deviceRetry": "다시 시도",
  "packaged.deviceConnecting": "{name}에 연결 중",
  "packaged.deviceFileFailed": "다른 PC에서 파일을 가져오지 못했어요. 그 PC가 켜져 있는지 확인한 뒤 다시 해 보세요.",
  "packaged.deviceTabOpen": "Wink가 열렸어요.",
  "packaged.deviceTabClose": "이 탭은 닫아도 돼요.",
  "google.signedIn": "로그인했어요",
  "google.signedInHint": "이 탭을 닫고 Wink로 돌아가세요.",
  "google.openingDashboard": "Wink 대시보드를 여는 중...",
  "google.openDashboard": "대시보드 열기",
  "google.notCompleted": "로그인을 마치지 못했어요",
  "google.notCompletedHint": "이 탭을 닫고 Wink에서 다시 해 보세요.",
  "google.failed": "로그인을 마치지 못했어요",
  "google.failedHint": "Wink로 돌아가 다시 해 보세요.",
  "native.copyLink": "링크 복사",
  "native.copyImage": "이미지 복사",
  "native.saveImage": "이미지를 다른 이름으로 저장",
  "native.showInFolder": "폴더에서 보기",
  "native.saveCopy": "사본 저장…",
  "native.saveCopyFailed": "사본을 저장하지 못했어요",
  "native.saveCopyFailedBody": "그 위치에 사본을 저장하지 못했어요. 다른 폴더를 골라 다시 해 보세요.",
  "native.copyPath": "경로 복사",
  "native.undo": "실행 취소",
  "native.redo": "다시 실행",
  "native.cut": "잘라내기",
  "native.copy": "복사",
  "native.paste": "붙여넣기",
  "native.pasteMatch": "붙여넣고 서식 맞추기",
  "native.selectAll": "모두 선택",
  "close.title": "Wink를 닫을까요?",
  "close.confirm": "닫기",
  "close.cancel": "취소",
  "close.workerOne": "작업자가 아직 실행 중이에요. Wink를 닫으면 멈춰요.",
  "close.workerMany": "작업자 {count}명이 아직 실행 중이에요. Wink를 닫으면 모두 멈춰요.",
  "close.bot": "봇이 아직 답하는 중이에요. Wink를 닫으면 멈춰요.",
  "close.both": "작업이 아직 진행 중이에요. Wink를 닫으면 멈춰요.",
  "update.ready": "Wink {version} 설치 준비가 끝났어요.",
  "update.restartDetail": "다시 시작하면 모든 창이 닫혀요.",
  "update.workersKeep": "작업자는 계속 실행돼요.",
  "update.restartNow": "지금 다시 시작",
  "update.later": "나중에",
  "update.backToStable": "안정 버전으로 돌아가기",
  "install.installing": "{name} 설치 중이에요. 1~2분 정도 걸릴 수 있어요...",
  "install.installingWithGit": "{name} 설치 중이에요. 먼저 Git이 필요해서 관리자 확인 창이 한 번 뜨고, 5분 정도 걸려요...",
  "install.theEngine": "엔진",
  "install.gitFailed": "Git은 설치하지 않았어요. 채팅은 Git 없이도 잘 돼요. 코딩 프로젝트에만 필요해요. 다시 하려면 G를 누르세요.",
  "install.pathAdded": "완료: Wink가 {folder} 폴더를 PATH에 추가했어요.",
  "install.nodeFailed": "Wink에 필요한 도우미(Node.js)가 설치되지 않았어요. https://nodejs.org 에서 받은 뒤 Wink에서 다시 해 보세요.",
  "install.failed": "설치가 끝나지 않았어요. Wink에서 다시 해 볼 수 있어요. 무슨 일이 있었는지는 위 내용에 있어요.",
  "install.driveFull": "저장 공간이 가득 찼어요. 공간을 비운 뒤 다시 시도해 주세요. Wink 설정 > 저장 공간",
};

const catalogs = { en, ko };
const FILE = "locale-preference.json";

export function detectLocale(tag) {
  const lower = String(tag ?? "").trim().toLowerCase().replaceAll("_", "-");
  if (lower === "ko" || lower.startsWith("ko-") || lower === "kor" || lower.startsWith("kor-")) {
    return "ko";
  }
  return "en";
}

export function isPreference(value) {
  return LOCALE_PREFERENCES.includes(value);
}

export function preferencePath(userDataDir) {
  return path.join(userDataDir, FILE);
}

export function readPreference(userDataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(preferencePath(userDataDir), "utf8"));
    if (isPreference(parsed?.preference)) return parsed.preference;
  } catch {
    /* missing or unreadable - follow the OS */
  }
  return DEFAULT_PREFERENCE;
}

export function writePreference(userDataDir, preference) {
  if (!isPreference(preference)) return readPreference(userDataDir);
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(preferencePath(userDataDir), `${JSON.stringify({ preference })}\n`, "utf8");
  return preference;
}

export function resolveLocale(preference, osTag) {
  if (preference === "en" || preference === "ko") return preference;
  return detectLocale(osTag);
}

export function translate(locale, key, vars) {
  const table = catalogs[locale] ?? catalogs.en;
  let phrase = table[key] ?? catalogs.en[key] ?? key;
  if (!vars) return phrase;
  for (const [name, value] of Object.entries(vars)) {
    phrase = phrase.replaceAll(`{${name}}`, () => String(value));
  }
  return phrase;
}

export function uiFontStack() {
  return "-apple-system,BlinkMacSystemFont,'Segoe UI','Malgun Gothic','Apple SD Gothic Neo',system-ui,sans-serif";
}

export { en, ko };

