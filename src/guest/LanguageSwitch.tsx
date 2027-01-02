import { type Language, locale, pickLanguage, say } from "./words";
import "./language-switch.css";

const LANGUAGES: [Language, string][] = [["en", "English"], ["ko", "한국어"]];

export function LanguageSwitch() {
  return (
    <div className="language" role="group" aria-label={say("language")}>
      {LANGUAGES.map(([id, name]) => <button key={id} type="button" lang={id} aria-pressed={locale === id} onClick={() => pickLanguage(id)}>{name}</button>)}
    </div>
  );
}
