import { existsSync } from "node:fs";

import { PACKAGED_FILES } from "./proxy-paths.ts";

const ASK_FOR_KEY = "Use request_credential for API keys and ask_user for questions.";

// Resolved once at startup: the system text must stay static per install.
export function loadCredentialPrompt(file: string = PACKAGED_FILES.winkGuide): string {
  if (!existsSync(file)) {
    console.warn(`wink guide: could not find ${file}; the prompt ships without its pointer`);
    return ASK_FOR_KEY;
  }
  return `${ASK_FOR_KEY} Wink guide at ${file}.`;
}

export const CREDENTIAL_PROMPT = loadCredentialPrompt();
