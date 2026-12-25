const LINE = "(?:\\r\\n|[\\n\\r\\u2028\\u2029])";
// \s misses blanks a page still draws as empty room: format and control characters, Hangul fillers, blank braille
const BLANK = "(?:[^\\S\\n\\r\\u2028\\u2029]|[\\p{Cf}\\u115f\\u1160\\u2800\\u3164\\uffa0])";
/** A run of blanks long enough to hide what follows it. */
export const LONG_BLANK = new RegExp(`((?:${BLANK}*${LINE}){4,}|${BLANK}{25,})`, "gu");

/** What a run is named by: its line breaks, or its characters when it has none. */
export function countBlanks(run: string): { lines: number; spaces: number } {
  const lines = run.match(new RegExp(LINE, "g"))?.length ?? 0;
  return { lines, spaces: lines ? 0 : [...run].length };
}
