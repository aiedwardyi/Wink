// A long answer goes to the voice in pieces: OpenAI takes at most 500 tokens in one message.
const PIECE_TOKENS = 450;
const CODE = /(```|~~~)[\s\S]*?(?:\1|$)/g;
const TABLE = /^[^\n]*\|[^\n]*\n[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-*:?[ \t]*)+(?:\n[^\n]*\|[^\n]*)*/gm;

/** More tokens than the text can really take: a word is a few letters each, a digit or a Korean syllable up to one or more. */
function cost(text: string) {
  let sum = 0;
  for (const char of text) sum += /[a-z ]/i.test(char) ? 0.4 : char < "\u0080" ? 1 : 1.5;
  return sum;
}

function pack(parts: string[], split: (part: string) => string[]): string[] {
  const packed: string[] = [];
  for (const part of parts.flatMap(part => cost(part) > PIECE_TOKENS ? split(part) : [part])) {
    const last = packed.at(-1);
    if (last !== undefined && cost(last + part) <= PIECE_TOKENS) packed[packed.length - 1] = last + part;
    else packed.push(part);
  }
  return packed;
}

/** The answer as the voice reads it, in order. `left`: it had code or a table, which stay in the chat. */
export function spokenPieces(answer: string) {
  const text = answer.replace(CODE, "\n").replace(TABLE, "\n");
  const left = text !== answer;
  const plain = left ? text.replace(/\n{3,}/g, "\n\n").trim() : text;
  const sentences = plain.split(/(?<=[^\d\s][.!?。！？]["'”’)]*\s+|\n+)/u);
  const pieces = pack(sentences, sentence => pack(sentence.split(/(?<=\s+)/u), word => pack(Array.from(word), char => [char])));
  return { pieces: pieces.length > 1 ? pieces.map(piece => piece.trim()).filter(Boolean) : pieces.filter(piece => piece.trim()), left };
}
