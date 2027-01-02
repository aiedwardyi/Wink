/** The rows earlier versions wrote when two PCs changed one chat. Nothing writes them any more, and no one is shown them. */
export const CONFLICT_NOTICE = "This chat also changed on another PC. The other PC's copy was saved as a conflict file.";
export const CONFLICT_NOTICE_V2 = "This chat also changed on another PC. Both versions were kept.";
export const NOTICE_NAMES = [CONFLICT_NOTICE, CONFLICT_NOTICE_V2].map((notice) => `error: ${notice}`);

export const isConflictNotice = (row: { kind?: string; tool?: { name: string } }): boolean => row.kind === "activity" && NOTICE_NAMES.includes(row.tool?.name ?? "");
