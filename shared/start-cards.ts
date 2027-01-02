/** Who plays in line 4: named on the start page, then brought in. */
export const duoPlayer = { en: "Lyra", ko: "라이라" } as const;
/** Where a bot has that name already, the next free one. */
export function freePlayer(locale: "en" | "ko", bots: readonly { name: string }[]) {
  const names = new Set(bots.map((bot) => bot.name.trim().toLowerCase()));
  let free: string = duoPlayer[locale];
  for (let n = 2; names.has(free.toLowerCase()); n++) free = `${duoPlayer[locale]} ${n}`;
  return free;
}

export function duoLine(locale: "en" | "ko", lead: string, scout: string) {
  return locale === "ko"
    ? `@${scout} 게임 ‘별을 향해’를 해 보고 불편한 점 하나를 @${lead}에게 알려 주세요. @${lead} 고친 뒤 @${scout}에게 다시 해 달라고 해 주세요. 두 번만 해 주세요. 제가 새 게임을 열 때까지 하던 게임은 그대로 둬 주세요.`
    : `@${scout} play Star Hop. Tell @${lead} one thing that got in your way. @${lead} fix it and ask @${scout} to try again. Do this twice. Let me keep playing until I open the new game.`;
}
