const SERVICES = ["Claude", "Codex", "GitHub", "Google", "OpenAI", "Gemini", "ChatGPT"];
const SERVICE = new RegExp(`(?:^|\\s)(${SERVICES.join("|")})(?=[,.!?]?(?:\\s|$)|에)`, "iu");
const MACHINES = ["Home", "Work", "Laptop"];

export type RingOpening = { id?: string; line: string; spoken: boolean; early?: ArrayBuffer[] };

// Only these names can cross from a blocker or an old notification into speech.
export function ringAsk(note: string, locale: "en" | "ko", kind?: string) {
  const target = note.match(/\b(?:sign|log)[ -]?in (?:to |on |at )?(.+)$/iu)?.[1];
  const mentioned = target?.match(SERVICE)?.[1] ?? note.match(SERVICE)?.[1];
  const service = SERVICES.find(place => place.toLowerCase() === mentioned?.toLowerCase());
  const machine = MACHINES.find(place => new RegExp(`(?:\\b(?:on|at|into|to) ${place}(?=[,.!?]?(?:\\s|$))|${place}에서)`, "iu").test(note));
  const login = kind === "login" || /\b(?:sign|log)[ -]?in\b|로그인/iu.test(note);
  const credit = /\b(?:credits?|quota|billing)\b|크레딧|한도/iu.test(note);
  if (locale === "ko") {
    const where = machine ? machine + "에서 " : "";
    const who = service ? service + " " : "";
    if (login) return `나 ${where}${who}로그인 좀 해줄래?`;
    return `나 ${where}${who}${credit ? "크레딧" : "연결"} 좀 확인해 줄래?`;
  }
  const where = machine ? " on " + machine : "";
  if (login) return `Hey, can you come sign in${service ? " to " + service : ""}${where} real quick for me?`;
  return `Hey, can you check ${service ? service + " " : "my "}${credit ? "credits" : "connection"}${where} for me?`;
}
