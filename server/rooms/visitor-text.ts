// What a guest reads of a line: a full path keeps only its last part, keys, tokens and group codes are masked.
import { redactSecretsInText } from "../../shared/redact.ts";
import { hideFolders } from "./visitor-paths.ts";
import { liveShortCodes } from "./invites.ts";

const SHORT_CODE = /(?<![A-Za-z0-9])[2-9A-HJ-NP-Z]{6}(?:[2-9A-HJ-NP-Z]{2})?(?![A-Za-z0-9])/gi;

export function visitorText(text: string): string {
  let codes: Set<string> | undefined;
  const masked = redactSecretsInText(text).replace(SHORT_CODE, (code) => ((codes ??= liveShortCodes()).has(code.toUpperCase()) ? "«group code»" : code));
  return hideFolders(masked);
}
