import type { Translate } from "./i18n";

const KEYS = {
  "helper-open": "engines.helperOpen",
  "still-working": "engines.stillWorking",
  "sign-out-failed": "engines.signOutFailed",
} as const;

/** The engine name as the row shows it, without the Antigravity qualifier. */
export function engineRowName(name: string) {
  return name.replace(/ \(Antigravity\)$/, "");
}

/** The row's sentence for a sign-out the server refused, or undefined when the code is not one of those reasons. */
export function signOutRefusal(code: unknown, name: string, translate: Translate): string | undefined {
  if (typeof code !== "string" || !(code in KEYS)) return undefined;
  return translate(KEYS[code as keyof typeof KEYS], { name: engineRowName(name) });
}
