const HALF = "오전|오후|[ap](?:\\.?m\\.?)?";
// One digit of minutes needs its ":" or "시": "123" is 1:23, and "7.5" can mean half past seven.
const TIME = new RegExp(`^(${HALF})?\\s*(\\d{1,2})(?:시|\\s*[:.시]?\\s*(\\d\\d)분?|\\s*[:시]\\s*(\\d)분?)?\\s*(${HALF})?$`);

/** A time as people type it ("7:40", "740", "7:40 pm", "오후 7시") as "HH:MM", or null when it reads as none. */
export function readTime(text: string): string | null {
  const [, before, hours, two, one = "0", after] = TIME.exec(text.trim().toLowerCase()) ?? [];
  const minutes = two ?? `0${one}`;
  const half = before ?? after;
  const late = half === "오후" || half?.startsWith("p");
  let hour = Number(hours);
  if (half && hour === 12) hour = 0;
  if (late && hour < 12) hour += 12;
  if (!(hour < (half && !late ? 12 : 24)) || minutes > "59") return null;
  return `${String(hour).padStart(2, "0")}:${minutes}`;
}
