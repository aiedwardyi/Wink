// Preloaded with --import into a harness boot: while CLOCK_FILE holds "+<ms>" Date.now runs that far ahead, while it holds "=<ms>" Date.now stays there.
import { existsSync, readFileSync } from "node:fs";

const file = process.env.CLOCK_FILE!;
const now = Date.now.bind(Date);
Date.now = () => {
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (text.startsWith("=")) return Number(text.slice(1));
  return now() + (text.startsWith("+") ? Number(text.slice(1)) : 0);
};
