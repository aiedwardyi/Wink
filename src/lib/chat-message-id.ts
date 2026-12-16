import type { Message } from "@/state/store";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

declare global {
  interface Document {
    winkRows?: Map<string, { id?: string; peer?: boolean; reply?: string; stopped?: true; versions?: string[]; progress?: true; card?: Message }>;
  }
}

/** The id Wink saved a page row under, as nativeMessageId makes it on the server.
 *  SubtleCrypto is missing over plain HTTP, where a phone can open the chat. */
export function chatMessageId(threadId: string, id: string, doc?: Document) {
  const saved = doc?.winkRows?.get(id)?.id;
  if (saved) return saved;
  return id.startsWith("saved-") ? id.slice(6) : bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([threadId, id]))));
}
