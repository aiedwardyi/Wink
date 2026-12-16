import { en, ko } from "../../src/lib/i18n-catalog.ts";

// These are the page's message IDs. Reuse the same words as group chats.
// English is the source language. Leave it alone unless it names a different feature.
const words = {
  "e037b5138d879a2a": ["The bot won't see earlier messages in this conversation.", "봇은 이 대화의 이전 메시지를 볼 수 없습니다."],
  "7675677d0e0f3d4d": ["This conversation is no longer available", "이 대화를 더 이상 사용할 수 없습니다"],
  "a0723eefb9a880c7": ["Skill", "스킬"],
  "cf1deab87ce46a07": ["Worker waiting", "작업자 대기 중"],
  "70072b424c800470": [["Stop worker ", ["threadTitle"]], ["작업자 ", ["threadTitle"], " 중지"]],
  "cca1b18e73991009": [[["model"], " worker: ", ["status"]], [["model"], " 작업자: ", ["status"]]],
  "f52e87345a345e4a": [[["server"], " needs a sign-in in Wink"], [["server"], " 서버는 Wink에서 로그인해야 합니다"]],
  "06dea1c0b1c820eb": ["Open workers in panel", "패널에서 작업자 열기"],
  "fe3b3460786d3529": ["Worker of", "상위 대화"],
  "4764ea56fa675e1b": [en["find.placeholder"], ko["find.placeholder"]],
  "9b9e4718603d7ee4": [en["activity.switchModel"], ko["activity.switchModel"]],
  "80391d61ed9e0839": [en["chat.resume"], ko["chat.resume"]],
  "cd358c393d027b01": ["No skills found. Try / to browse commands.", "스킬을 찾을 수 없습니다. 명령을 둘러보려면 /를 입력하세요."],
  "574819fc38a37ad1": ["Run skill", "스킬 실행"],
  "5b64e8bec77304dd": ["Run command", "명령 실행"],
  "071b8c1c6ac06f60": ["Send a message to decline and redirect the bot", "거부하고 봇의 방향을 바꾸려면 메시지를 보내세요"],
  "071df873d735b899": [en["chrome.botFallback"], ko["chrome.botFallback"]],
  "5582011065039481": [en["chrome.botFallback"], ko["chrome.botFallback"]],
  "7e061a21f32d4640": [en["chrome.botFallback"], ko["chrome.botFallback"]],
  "56a3cb02e961194c": [en["code.noHelpers"], ko["code.noHelpers"]],
  "9a471246c0b75e69": [en["workers.tooltip"], ko["workers.tooltip"]],
  "b4e94c16db1d9373": ["worker", ko["code.worker"]],
  "c2c58c0234355f79": [en["code.worker"], ko["code.worker"]],
  "2188eee8f81b0f51": ["Open worker", "작업자 열기"],
  "8fb2556815ae2a75": ["Open worker conversation", "작업자 대화 열기"],
  "3237699bd13dd4bb": ["Stop worker", "작업자 중지"],
  "e7f34f4a3a1ad8ad": ["Stop worker", "작업자 중지"],
  "37369a29116b293b": ["Back to workers", "작업자 목록으로 돌아가기"],
  "bb587c71ad619254": ["Could not load workers", "작업자를 불러올 수 없습니다"],
  "4366cec76d6e7174": ["Could not stop worker", "작업자를 중지할 수 없습니다"],
  "4740c38b2edd194d": ["Read only. These workers cannot take messages.", "읽기 전용입니다. 이 작업자는 메시지를 받을 수 없습니다."],
  "d567966a45ff32be": [en["workers.tooltip"], ko["workers.tooltip"]],
  "06eaa31e4413f4f0": ["Open parent conversation", "상위 대화 열기"],
  "8199deb7ae65312b": ["Parent conversation", "상위 대화"],
  "ded43a280aed9f20": ["Open conversation", "대화 열기"],
  "f3de0e2fedbaace6": ["Could not load this conversation", "이 대화를 불러올 수 없습니다"],
  "e09777ac514010b6": ["Loading conversation context…", "대화 컨텍스트를 불러오는 중…"],
  "7caa0727e1cf8198": ["This conversation exceeds the attachment size limit. Try a shorter conversation.", "이 대화는 첨부 파일 크기 한도를 초과합니다. 더 짧은 대화를 사용해 보세요."],
  "4a2910e1cc245da8": ["No account available", "사용 가능한 계정 없음"],
  "4d6e99a8f2d89906": ["Open account settings", "계정 설정 열기"],
  "2c9f15303f6643dd": [en["settings.section.account"], ko["settings.section.account"]],
  "c1899370994a56c8": [en["settings.section.account"], ko["settings.section.account"]],
  "e192542627d83ad6": [null, ko["composer.sendMessage"]],
  "5021defe00a6ff4a": [null, ko["chat.sendQueuedNow"]],
  "e7bc4bcbd3a22324": [null, ko["composer.stopTurn"]],
  "e5dfaa50846e9451": [null, [["title"], ko["composer.messageAria"].replace("{name}", "")]],
};

// A few notices use the English sentence as their key. Give them their
// existing catalog ID so changing English does not break Korean lookup.
const notices = new Map([
  ["The agent won't see earlier messages in this thread.", "e037b5138d879a2a"],
  ["This thread is no longer available", "7675677d0e0f3d4d"],
  ["Provider Skill", "a0723eefb9a880c7"],
  ["Subagent waiting", "cf1deab87ce46a07"],
]);

const korean = JSON.stringify(Object.fromEntries(Object.entries(words).map(([id, pair]) => [id, pair[1]])));

// Only change the language table or a keyed English fallback. Messages, names,
// filenames and tool output never pass through these replacements.
export function chatAsset(path, bytes) {
  if (/^\/assets\/ko-[\w-]+\.js$/.test(path)) {
    const source = bytes.toString();
    const table = /[,{]([\w$]+) as default[,}]/.exec(source)?.[1];
    return table ? source + "\nObject.assign(" + table + "," + korean + ");" : bytes;
  }
  if (!/^\/assets\/(ChatView|ReadOnlyThreadTimeline)-[\w-]+\.js$/.test(path)) return bytes;
  return bytes.toString()
    .replace(/(_hash:`([a-f0-9]{16})`,(?:\$_tree|children):)(?:`[^`]*`|\[(?:\[?`[^`]*`\]?,?)+\])/g,
      (match, prefix, id) => words[id]?.[0] ? prefix + JSON.stringify(words[id][0]) : match)
    .replace(/(?<=\()[\w$]+\(`([^`$]{1,90})`\)/g, (match, text) => {
      const id = notices.get(text);
      return id ? JSON.stringify({ $_hash: id, tree: words[id][0], values: {}, formats: {} }) : match;
    });
}
