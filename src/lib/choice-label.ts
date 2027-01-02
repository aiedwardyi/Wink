import { PICK_WORDS } from "../../shared/pick-observation";

const MARK = new RegExp(`^[(（]${PICK_WORDS}[)）]\\s*|\\s*[(（]${PICK_WORDS}[)）]$`, "i");

// a bot marks its own pick "(my pick)" before or after its words; the answer keeps the bot's own words, the label leaves the mark out
export function choiceLabel(choice: string): { text: string; recommended: boolean } {
  const text = choice.trim().replace(MARK, "");
  return text === choice.trim() ? { text: choice, recommended: false } : { text, recommended: true };
}
