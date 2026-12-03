export const REFRESH_PATH: string;
export const POSIX_PATH: string;
export function signInEnv(driverKind: string | undefined, platform: string): string;
export function pastedInstall(install: { command: string; signInCommand?: string; driverKind?: string }, platform: string | undefined): string;
