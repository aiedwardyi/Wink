/** Where a group worked before one of its moves; `turns` were running at the move and stayed there. */
export type LeftFolder = { cwd: string | null; until: number; turns?: string[] };

/** The folder a line's turn ran in when that is not the group's folder now; null = each member's own. */
export function leftFolder(chat: { leftFolders?: LeftFolder[] } | undefined, line: { at?: number; replyTurnId?: string }): string | null | undefined {
  const left = chat?.leftFolders;
  const stayed = line.replyTurnId && left?.find((folder) => folder.turns?.includes(line.replyTurnId!));
  return (stayed || left?.find((folder) => (line.at ?? Infinity) < folder.until))?.cwd;
}
