export declare function createTerminalScreen(options?: { cols?: number; rows?: number; scrollback?: number }): {
  consume(data: string): void;
  resize(cols: number, rows: number): void;
  snapshot(options?: { maxScreenChars?: number; maxScrollbackChars?: number; maxScreenRuns?: number }): { cols: number; rows: number; screenText: string; recentText: string; truncated: boolean };
  text(): string;
};
