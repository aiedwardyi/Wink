/** The name itself, or its first free number: "Mira", "Mira 2", "Mira 3". */
export function unusedName(name: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((each) => each.trim().toLowerCase()));
  let free = name;
  for (let i = 2; used.has(free.toLowerCase()); i++) free = `${name} ${i}`;
  return free;
}
