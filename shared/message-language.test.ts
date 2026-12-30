import { expect, it } from "vitest";

import { mayBeInBoth, onlyRepeats, saysNothingNew } from "./message-language.ts";

it.each([
  "작업 완료 (Task completed)", "Task completed (작업 완료).", "작업 완료 [Task completed] ✅", "작업 완료: Task completed", "작업 완료:Task completed",
  "배포 완료했습니다/Deployment is finished", "Deployment is finished/배포 완료했습니다", "서명한 양식을 스캔하세요. Please scan the signed form.",
  "배포가 끝났어요. 확인해 주세요. The deploy is done. Please check.", "네! Yes!",
])("finds both languages on one line: %s", (text) => {
  expect(mayBeInBoth(text)).toBe(true);
});

it.each([
  "2026/12/30에 만나요", "회의 시간: 9:30 am", "월/수 수업이 있어요", "C:/내 문서/my file here", "문서는 docs/사용자/read me first", "https://example.org/한글/page 확인",
  "사진은 [앨범](https://example.org/my album)에 있어요", "담당자는 김민지 (Minji Kim)", "담당자는 김민지(Minji Kim)님입니다", "담당자: Minji Kim", "Contact Minji Kim (김민지)",
  "승인/approve 버튼을 누르세요", "서버 (main server)를 재시작하세요", "Dr. 김 선생님이 오십니다",
])("leaves a line whole: %s", (text) => {
  expect(mayBeInBoth(text)).toBe(false);
});

it.each([
  ["en", "Do not delete the backup.\n백업을 삭제하세요.", "Do not delete the backup.\nDelete the backup."],
  ["en", "Delete the backup.\n백업을 삭제하지 마세요.", "Delete the backup.\nDo not delete the backup."],
  ["en", "do not delete the backup.\n백업을 삭제하세요.", "do not delete the backup.\ndelete the backup."],
  ["ko", "백업을 삭제하지 마세요.\nDelete the backup.", "백업을 삭제하지 마세요.\n백업을 삭제하세요."],
  ["ko", "초대장은 안 보냈어요.\nI sent the invitation.", "초대장은 안 보냈어요.\n보냈어요."],
] as const)("never counts a turned-around line as said (%s): %s", (lang, message, translation) => {
  expect(saysNothingNew(translation, message, lang)).toBe(false);
});

it.each([
  ["en", "Do not delete the backup.\n백업을 삭제하지 마세요.", "Do not delete the backup.\nDon't delete the backup."],
  ["en", "Check the backup. Do not delete the backup.\n백업을 확인하세요. 백업을 삭제하지 마세요.", "Check the backup. Do not delete the backup.\nPlease check the backup. Please don't delete the backup."],
  ["ko", "백업을 삭제하지 마세요.\nDo not delete the backup.", "백업을 삭제하지 마세요.\n백업을 삭제하지 마십시오."],
] as const)("counts the same warning in other words as said (%s): %s", (lang, message, translation) => {
  expect(saysNothingNew(translation, message, lang)).toBe(true);
});

it.each([
  ["Pay 12 now (지금 1.2를 내세요)", "Pay 12 now (Pay 1.2 now)"],
  ["Pay 12 now.\n지금 1.2를 내세요.", "Pay 12 now.\nPay 1.2 now."],
  ["Set it to 5 (-5로 맞추세요)", "Set it to 5 (Set it to -5)"],
])("never takes another amount for a repeat: %s", (message, translation) => {
  expect(onlyRepeats(translation, message)).toBe(false);
});

it.each([
  ["It costs 1000 won (1,000원입니다)", "It costs 1000 won (It costs 1,000 won)"],
  ["Take 3-5 pills (3-5알 드세요).", "Take 3-5 pills (Take 3-5 pills)."],
  ["It is 1.5 now (지금 1.5입니다)", "It is 1.5 now (It is 1.5 now)"],
])("takes the same amount for a repeat however it is written: %s", (message, translation) => {
  expect(onlyRepeats(translation, message)).toBe(true);
});

it("counts a one-line pair as said", () => {
  expect(saysNothingNew("Task completed (Task completed)", "작업 완료 (Task completed)", "en")).toBe(true);
  expect(saysNothingNew("작업 완료 (작업 완료)", "작업 완료 (Task completed)", "ko")).toBe(true);
});
