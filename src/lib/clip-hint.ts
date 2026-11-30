/** Cut a one-line hint to fit `room` px, ending in an ellipsis; `width` measures a string in px. */
export function clipHint(text: string, room: number, width: (s: string) => number): string {
  if (room <= 0 || width(text) <= room) return text;
  let end = text.length;
  while (end > 1 && width(`${text.slice(0, end).trimEnd()}…`) > room) end--;
  return `${text.slice(0, end).trimEnd()}…`;
}
