export const CODEX_PANE_ENV: readonly string[];
export function codexConfigArg(arg: string, next?: string): { value: string | undefined; count: number } | undefined;
export function legacyCodexPaneVar(value: string): string | undefined;
