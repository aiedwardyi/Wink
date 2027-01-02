const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** `and`: a sentence for a person. Two PCs compare a card's own list word for word, so that keeps its commas and order. */
export const dayWords = (weekdays: number[], and = false): string => and
  ? new Intl.ListFormat("en").format([...weekdays].sort((a, b) => (a + 6) % 7 - (b + 6) % 7).map((day) => DAYS[day]!))
  : weekdays.map((day) => DAYS[day]).join(", ");

export function intervalWords(minutes: number, weekdays: number[], and = false): string {
  const [count, unit] = minutes % 60 ? [minutes, "minute"] : [minutes / 60, "hour"];
  return `Every ${count === 1 ? unit : `${count} ${unit}s`}${weekdays.length === 7 ? "" : ` on ${dayWords(weekdays, and)}`}`;
}
