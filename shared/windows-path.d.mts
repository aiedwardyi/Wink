export function windowsKnownDirs(env?: Record<string, string | undefined>): string[];
export function withKnownWindowsDirs(path: string, env?: Record<string, string | undefined>): string;
export function isFile(p: string): boolean;
export function windowsFile(cli: string, path: string, pathExt?: string): string | null;
export function windowsNode(near: string, whichWin: (cli: string) => string | null): string | null;
export function parseCmdShim(shim: string, nodeExe: (near: string) => string | null): { command: string; args: string[] } | null;
