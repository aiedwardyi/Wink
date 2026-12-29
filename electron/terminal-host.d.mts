export function terminalEnvironment(source?: NodeJS.ProcessEnv): Record<string, string>;

export interface TerminalHostRun {
  botId: string;
  paneId: string;
  label: string | null;
  engine: string;
  accountId: string;
  accountGeneration: number;
  state: string;
}

export interface TerminalHost {
  previewProcess(project: { botId: string; cwd: string; pid: number }): Promise<string | undefined>;
  openForBot(
    botId: string,
    input?: { command?: string; label?: string; cwd?: string },
  ): Promise<{ sessionId: string; generation: number; hold?: string; line?: string }>;
  sendBot(
    botId: string,
    input: { sessionId: string; generation: number; text: string; enter?: boolean; paste?: boolean; threadId?: string },
    options?: { person?: boolean; typed?: boolean; gone?: () => boolean },
  ): Promise<{ sessionId: string; generation: number; hold?: string; note?: string; undrawn?: boolean | "typed"; submittedAt?: number; untilEnter?: number }>;
  livePanesForAccount(accountId: string, engine?: string): { count: number; unknown: number; generations: Record<string, number> };
  liveAccountRuns(filter?: { botId?: string; engine?: string }): TerminalHostRun[];
  dispose(): Promise<void>;
}

export function createTerminalHost(options: {
  authorize(): void;
  owner(): { id: number; isDestroyed(): boolean; send(...args: readonly string[]): void } | null;
  resolveCwd(botId: string): Promise<string | { cwd: string }>;
  workerLaunch?: (...args: never[]) => Promise<{ kind: string } | null>;
  workerAccountsEnabled?: boolean;
  setPriority?(): void;
  loadPty(): { spawn(...args: never[]): { onData(): void; onExit(): void; write(data: string): void; resize(): void; kill(): void } };
  platform?: string;
  freeMemory?(): number;
  vmStat?(): string;
}): TerminalHost;
