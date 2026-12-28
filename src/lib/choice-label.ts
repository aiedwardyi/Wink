// a bot marks its own pick "(my pick)"; the answer keeps the bot's own words, the label leaves the mark out
const PICK = /\s*\((?:my pick|recommended)\)\s*/i;

export function choiceLabel(choice: string): { text: string; recommended: boolean } {
  return PICK.test(choice) ? { text: choice.replace(PICK, " ").trim(), recommended: true } : { text: choice, recommended: false };
}
