/** What may read a text file: UTF-16 names itself in its first two bytes; anything else is UTF-8 or Korean Windows (CP949) text. */
export function textDecoders(head: Uint8Array): TextDecoder[] {
  const utf16 = head[0] === 0xff && head[1] === 0xfe ? "utf-16le" : head[0] === 0xfe && head[1] === 0xff ? "utf-16be" : null;
  return (utf16 ? [utf16] : ["utf-8", "euc-kr"]).map((encoding) => new TextDecoder(encoding, { fatal: true }));
}

/** A text file's words in the encoding its bytes fit. */
export function fileText(bytes: Uint8Array): string {
  for (const decoder of textDecoders(bytes)) {
    try {
      return decoder.decode(bytes);
    } catch { /* not this encoding */ }
  }
  return new TextDecoder().decode(bytes);
}
