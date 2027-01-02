export declare const ACCOUNT_SELECTOR: RegExp;
export declare const CODEX_REFERENCE: RegExp;
export declare const CARD_NEXT: string;
export declare const HOME_SELECTOR: RegExp;
export declare const UNMANAGED_HOME_SELECTOR: RegExp;
export declare function isEngineSignIn(command: string): boolean;
export declare function workerEngine(executable?: string): string | undefined;
export declare function readWorkerCommand(command: string, windows: boolean): {
  prefixes: Array<{ name: string; value: string }>;
  rest: string;
  signIn?: boolean;
  wrapped?: boolean;
  head?: { engine: string; executable: string; start: number; end: number; argsStart: number; direct: boolean; needsCall: boolean };
};
export declare function assignedEnvNames(command: string): Set<string>;
export declare function hasAccountSelectorAssignment(command: string, selectors?: RegExp | readonly string[]): boolean;
