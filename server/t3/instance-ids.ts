export const nativeIds = new Map([["claude", "claudeAgent"], ["grok", "grokAgent"], ["antigravity", "gemini"]]);
export const sharedIds = new Map([...nativeIds].map(([shared, native]) => [native, shared]));
