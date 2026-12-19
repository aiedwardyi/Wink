export declare const ACCOUNT_SELECTOR: RegExp;
export declare const HOME_SELECTOR: RegExp;
export declare const UNMANAGED_HOME_SELECTOR: RegExp;
export declare function isEngineSignIn(command: string): boolean;
export declare function parseWorkerEnvPrefixes(command: string): {
  prefixes: Array<{ name: string; value: string }>;
  rest: string;
};
export declare function assignedEnvNames(command: string): Set<string>;
export declare function hasAccountSelectorAssignment(command: string, selectors?: RegExp | readonly string[]): boolean;
