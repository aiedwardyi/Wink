// Each CLI's exact words for a subscription it can't use until it is paid again (checked against claude 2.1.351 and codex 0.178.0).
const PAYMENT_DUE = [
  "Claude Code can't use your Claude subscription, usually because a payment is past due",
  "Claude Code can't use your Claude subscription, usually because your organization's payment is past due, its plan has ended",
  // An ended ChatGPT plan falls back to a free one, which has no Codex.
  "To use Codex with your ChatGPT plan, upgrade to Plus",
];

export function isPaymentDue(message: string): boolean {
  return PAYMENT_DUE.some((text) => message.includes(text));
}

export function isSignOut(message: unknown): boolean {
  return /(?:\bstatus\s*:?\s*401\b|\bHTTP(?:\/[\d.]+)?\s+401\b|\b401\s+unauthorized\b|\bmissing bearer\b|(?<!\bproxy[\s-])\bauthentication required\b|\bnot (?:logged|signed) in\b|\bAPI Error:\s*401\s*\{[^\n]*"type"\s*:\s*"authentication_error"|\bOAuth session expired\b|\blogin (?:has )?expired\b|\blogin reached its time limit\b|\bOAuth token (?:has been )?revoked\b|\bClaude session has expired\b|\brun \/login\b|\bunauthori[sz]ed\s*\(code\s*401\)|\bstill unauthorized after a token refresh\b|\bAPI key\b[^\n]{0,40}\bwas rejected\b|\brun `(?:muse|grok) login`)/i.test(String(message ?? ""));
}
