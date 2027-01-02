/** A line someone taught in a group and the bot's owner kept, as MEMORY.md holds it. */
const NOTE = /^\s*[-*+]\s+(.+?)\s+\(from ([^(),]+), noted (\d{4}-\d{2}-\d{2})\)\s*$/;

export function lessonNote(line: string): { text: string; from: string; day: string } | null {
  const note = NOTE.exec(line);
  return note && { text: note[1]!, from: note[2]!, day: note[3]! };
}

export const lessonNoteLine = (text: string, from: string, day: string) => `- ${text} (from ${from}, noted ${day})`;
