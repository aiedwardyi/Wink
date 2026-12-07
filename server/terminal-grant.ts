import { createHmac } from "node:crypto";

export const TERMINAL_GRANT_PREFIX = "orbit-terminal-read-v1";
export const TERMINAL_SEND_GRANT_PREFIX = "orbit-terminal-send-v1";
export const TERMINAL_INPUT_GRANT_PREFIX = "orbit-terminal-input-v1";
export const TERMINAL_PANE_COUNTS_GRANT_PREFIX = "orbit-terminal-pane-counts-v1";
export const UPDATE_GRANT_PREFIX = "orbit-update-v1";
export const STORAGE_GRANT_PREFIX = "orbit-storage-v1";

const BOT_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export function terminalReadGrant(token: string, botId: string): string {
  if (!token || !BOT_ID_RE.test(botId)) throw new Error("the shared terminal grant is invalid");
  return createHmac("sha256", token).update(`${TERMINAL_GRANT_PREFIX}:${botId}`).digest("base64url");
}

export function terminalSendGrant(token: string, botId: string): string {
  if (!token || !BOT_ID_RE.test(botId)) throw new Error("the shared terminal grant is invalid");
  return createHmac("sha256", token).update(`${TERMINAL_SEND_GRANT_PREFIX}:${botId}`).digest("base64url");
}

export function terminalInputGrant(token: string, botId: string): string {
  if (!token || !BOT_ID_RE.test(botId)) throw new Error("the shared terminal grant is invalid");
  return createHmac("sha256", token).update(`${TERMINAL_INPUT_GRANT_PREFIX}:${botId}`).digest("base64url");
}

export function updateGrant(token: string): string {
  if (!token) throw new Error("the shared update grant is invalid");
  return createHmac("sha256", token).update(UPDATE_GRANT_PREFIX).digest("base64url");
}

/** Fleet-wide read of worker-pane counts. Not a per-bot terminal grant. */
export function terminalPaneCountsGrant(token: string): string {
  if (!token) throw new Error("the shared terminal grant is invalid");
  return createHmac("sha256", token).update(TERMINAL_PANE_COUNTS_GRANT_PREFIX).digest("base64url");
}

/** Leftover-folder sizes and Clean up on the desktop. Not a terminal grant. */
export function storageGrant(token: string): string {
  if (!token) throw new Error("the shared storage grant is invalid");
  return createHmac("sha256", token).update(STORAGE_GRANT_PREFIX).digest("base64url");
}
