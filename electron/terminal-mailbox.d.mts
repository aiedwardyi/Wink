export function mailboxGrant(token: string, pane: string, bot: string, teacher: string): string;
export function postPaneNote(
  mailbox: { url: string; token: string },
  scope: { pane: string; bot: string; teacher: string },
  text: string, fetchImpl?: typeof fetch,
  identity?: { messageId: string; sentAt?: number; queued?: true; turnEnded?: true },
  permission?: "open" | "closed",
): Promise<void>;
export function terminalPaneEnv(
  base: Record<string, string | undefined>,
  pane: { pane: string; bot: string; teacher?: string; mailbox?: { url: string; token: string; binDir: string | null; scriptsBlocked?: boolean | null } | null },
): Record<string, string | undefined>;
export function installOrbitMsg(dir: string, platform?: NodeJS.Platform, profile?: string): Promise<string | null>;
export function orbitBinFiles(dir: string, profile?: string): Array<[string, string]>;
