import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

/** The id Wink saved a page row under, as nativeMessageId makes it on the server.
 *  SubtleCrypto is missing over plain HTTP, where a phone can open the chat. */
export function chatMessageId(threadId: string, id: string) {
  return id.startsWith("saved-") ? id.slice(6) : bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([threadId, id]))));
}
