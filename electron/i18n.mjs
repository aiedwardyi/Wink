// Packaged-system copy and native dialogs. The renderer has its own catalog;
// this module only needs the strings the main process paints before (or
// without) the React tree. Preference is stored in userData so an explicit
// Settings choice survives the boot-failure page.
import fs from "node:fs";
import path from "node:path";

export const LOCALE_PREFERENCES = ["system", "en", "ko"];
export const DEFAULT_PREFERENCE = "system";

const en = {
  "settings.startFresh.error": "Could not start fresh. Your data is unchanged.",
  "settings.startFresh.recoveryError": "Could not finish reset recovery. Your backup is safe.",
  "packaged.bootTitle": "Couldn't start the bot server",
  "packaged.bootPorts": "Every Wink port answered health checks from another process. Quit the other copy or program, then reopen Wink.",
  "packaged.bootTimeout": "The background server did not start in time. Quit and reopen Wink.",
  "packaged.bootCheckLog": "If it keeps happening, check the server log.",
  "packaged.connecting": "Connecting to the bot server…",
  "packaged.updating": "Updating Wink. It reopens in a moment.",
  "packaged.restarting": "The bot server stopped. Restarting…",
  "packaged.bootStopped": "The bot server keeps stopping. Quit and reopen Wink.",
  "packaged.chooseFolder": "Choose project folder",
  "packaged.exportDiagnostics": "Export diagnostics",
  "packaged.deviceLinkHelp": "On {name}, open Settings > Devices and click Copy Link. Paste it here once.",
  "packaged.deviceLinkSubmit": "Open",
  "packaged.deviceLinkInvalid": "That is not this PC's phone link.",
  "packaged.deviceUnreachable": "Can't reach {name}",
  "packaged.deviceUnreachableHelp": "Check that it's on and Tailscale is connected.",
  "packaged.deviceRelayUnreachableHelp": "Check that it's on and connected to the internet.",
  "packaged.deviceRetry": "Retry",
  "packaged.deviceConnecting": "Connecting to {name}",
  "packaged.deviceFileFailed": "Couldn't download that file from the other PC.",
  "packaged.deviceTabOpen": "Wink is open.",
  "packaged.deviceTabClose": "You can close this tab.",
  "google.signedIn": "You're signed in",
  "google.signedInHint": "You can close this tab and go back to Wink.",
  "google.openingDashboard": "Opening your Wink dashboard...",
  "google.openDashboard": "Open dashboard",
  "google.notCompleted": "Sign-in wasn't completed",
  "google.notCompletedHint": "You can close this tab and try again in Wink.",
  "google.failed": "Sign-in failed",
  "google.failedHint": "Go back to Wink and try again.",
  "native.copyLink": "Copy Link",
  "native.copyImage": "Copy Image",
  "native.saveImage": "Save Image As…",
  "native.showInFolder": "Show in folder",
  "native.saveCopy": "Save a copy…",
  "native.saveCopyFailed": "Couldn't save a copy",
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
  "close.unsaved": "Unsaved changes",
  "reload.title": "Reload Wink?",
  "reload.confirm": "Reload",
  "update.ready": "Wink {version} is ready.",
  "update.restartDetail": "Restarting closes every pane.",
  "update.workersKeep": "Workers keep running.",
  "update.restartNow": "Restart now",
  "update.later": "Later",
  "update.backToStable": "Back to stable release",
  "install.installing": "Installing {name}. This can take 1-2 minutes...",
  "install.installingWithGit": "Installing {name}. It needs Git first: one admin popup, about 5 minutes...",
  "install.theEngine": "the engine",
  "install.gitFailed": "Git was skipped. Chat works without it; Git is only needed for code projects. Press G to ask for Git again, or any other key to go on.",
  "install.pathAdded": "Done: Wink added {folder} to your PATH.",
  "install.signedIn": "Signed in. Go back to Wink; you can close this window.",
  "install.nodeFailed": "Node.js didn't install. Install Node.js LTS from https://nodejs.org, then try the install again in Wink.",
  "install.failed": "The install didn't finish. See the error above, then try the install again in Wink.",
};

const ko = {
  "settings.startFresh.error": "처음부터 다시 시작하지 못했어요. 데이터는 그대로예요.",
  "settings.startFresh.recoveryError": "초기화 복구를 마치지 못했어요. 백업은 안전해요.",
  "packaged.bootTitle": "봇 서버를 시작하지 못했습니다",
  "packaged.bootPorts": "Wink가 쓰는 포트를 모두 다른 프로그램이 쓰고 있어요. 실행 중인 다른 Wink나 그 프로그램을 종료한 뒤 Wink를 다시 여세요.",
  "packaged.bootTimeout": "백그라운드 서버가 제시간에 시작되지 않았습니다. Wink를 종료한 뒤 다시 여세요.",
  "packaged.bootCheckLog": "문제가 계속되면 서버 로그를 확인하세요.",
  "packaged.connecting": "봇 서버에 연결하는 중…",
  "packaged.updating": "Wink를 업데이트하는 중입니다. 잠시 후 다시 열립니다.",
  "packaged.restarting": "봇 서버가 멈췄습니다. 다시 시작하는 중…",
  "packaged.bootStopped": "봇 서버가 계속 멈춥니다. Wink를 종료한 뒤 다시 여세요.",
  "packaged.chooseFolder": "프로젝트 폴더 선택",
  "packaged.exportDiagnostics": "진단 내보내기",
  "packaged.deviceLinkHelp": "{name}에서 설정 > 기기를 열고 링크 복사를 누르세요. 여기에 한 번만 붙여넣으면 됩니다.",
  "packaged.deviceLinkSubmit": "열기",
  "packaged.deviceLinkInvalid": "이 PC의 휴대폰 링크가 아닙니다.",
  "packaged.deviceUnreachable": "{name}에 연결할 수 없습니다",
  "packaged.deviceUnreachableHelp": "켜져 있고 Tailscale이 연결되어 있는지 확인하세요.",
  "packaged.deviceRelayUnreachableHelp": "켜져 있고 인터넷에 연결되어 있는지 확인하세요.",
  "packaged.deviceRetry": "다시 시도",
  "packaged.deviceConnecting": "{name}에 연결 중",
  "packaged.deviceFileFailed": "다른 PC에서 파일을 내려받지 못했습니다.",
  "packaged.deviceTabOpen": "Wink가 열렸어요.",
  "packaged.deviceTabClose": "이 탭은 닫아도 돼요.",
  "google.signedIn": "로그인했어요",
  "google.signedInHint": "이 탭을 닫고 Wink로 돌아가세요.",
  "google.openingDashboard": "Wink 대시보드를 여는 중...",
  "google.openDashboard": "대시보드 열기",
  "google.notCompleted": "로그인을 마치지 못했어요",
  "google.notCompletedHint": "이 탭을 닫고 Wink에서 다시 시도하세요.",
  "google.failed": "로그인하지 못했어요",
  "google.failedHint": "Wink로 돌아가 다시 시도하세요.",
  "native.copyLink": "링크 복사",
  "native.copyImage": "이미지 복사",
  "native.saveImage": "이미지를 다른 이름으로 저장",
  "native.showInFolder": "폴더에서 보기",
  "native.saveCopy": "사본 저장…",
  "native.saveCopyFailed": "사본을 저장하지 못했습니다",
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
  "close.workerOne": "작업자가 아직 실행 중입니다. Wink를 닫으면 중지됩니다.",
  "close.workerMany": "작업자 {count}명이 아직 실행 중입니다. Wink를 닫으면 모두 중지됩니다.",
  "close.bot": "봇이 아직 답하는 중입니다. Wink를 닫으면 중지됩니다.",
  "close.both": "작업이 아직 진행 중입니다. Wink를 닫으면 중지됩니다.",
  "close.unsaved": "저장하지 않은 변경",
  "reload.title": "Wink를 새로 고칠까요?",
  "reload.confirm": "새로 고침",
  "update.ready": "Wink {version} 설치 준비가 끝났습니다.",
  "update.restartDetail": "다시 시작하면 모든 창이 닫힙니다.",
  "update.workersKeep": "작업자는 계속 실행됩니다.",
  "update.restartNow": "지금 다시 시작",
  "update.later": "나중에",
  "update.backToStable": "안정 버전으로 돌아가기",
  "install.installing": "{name} 설치 중이에요. 1~2분 정도 걸릴 수 있어요...",
  "install.installingWithGit": "{name} 설치 중이에요. 먼저 Git이 필요해서 관리자 확인 창이 한 번 뜨고, 5분 정도 걸려요...",
  "install.theEngine": "엔진",
  "install.gitFailed": "Git 설치를 건너뛰었어요. 채팅은 Git 없이도 돼요. Git은 코드 작업에만 필요해요. Git을 다시 요청하려면 G, 계속하려면 다른 키를 누르세요.",
  "install.pathAdded": "완료: Wink가 {folder} 폴더를 PATH에 추가했어요.",
  "install.signedIn": "로그인했어요. Wink로 돌아가세요. 이 창은 닫아도 돼요.",
  "install.nodeFailed": "Node.js가 설치되지 않았어요. https://nodejs.org 에서 Node.js LTS를 설치한 뒤 Wink에서 다시 설치해 주세요.",
  "install.failed": "설치가 끝나지 않았어요. 위의 오류를 확인한 뒤 Wink에서 다시 설치해 주세요.",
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

