// A short room code typed as eight boxes, like a sign-up verify code.
import { useEffect, useRef } from "react";
import { isImeKey } from "@/lib/composer-enter";

const SHORT_CODE_LENGTH = 8;
/** Codes minted before 8 characters still work until they expire: a paste or Enter sends one. */
const OLD_LENGTH = 6;
const KEEP = /[^2-9A-HJ-NP-Z]/g;
const PASTED = /^[2-9A-HJ-NP-Z]{1,8}$/;

// With Korean input on, letters arrive as Hangul; NFKD turns IME jamo and syllables into conjoining jamo, keyed here by 2-set layout.
const HANGUL_KEYS: Array<[number, string[]]> = [
  [0x1100, "R R S E E F A Q Q T T D W W C Z X V G".split(" ")],
  [0x1161, "K O I O J P U P H HK HO HL Y N NJ NP NL B M ML L".split(" ")],
  [0x11a8, "R R RT S SW SG E F FR FA FQ FT FX FV FG A Q QT T T D W C Z X V G".split(" ")],
];
const keyOf = (ch: string) => {
  const point = ch.codePointAt(0)!;
  for (const [start, keys] of HANGUL_KEYS) if (point >= start && point < start + keys.length) return keys[point - start];
  return ch;
};

export const shortCodeChars = (text: string) => [...text.normalize("NFKD")].map(keyOf).join("").toUpperCase().replace(KEEP, "");

/** The short code to send once spaces and dashes are dropped, or null: a typed 6 could be the start of an 8, so it goes only when `whole` (a paste or Enter). */
export const sendableShortCode = (text: string, whole: boolean): string | null => {
  const code = text.trim().toUpperCase().replace(/[\s-]/g, "");
  return /^[2-9A-HJ-NP-Z]{8}$/.test(code) || (whole && /^[2-9A-HJ-NP-Z]{6}$/.test(code)) ? code : null;
};

const BOX = "h-11 min-w-0 flex-1 rounded-lg border border-hairline/60 bg-inset text-center font-mono text-[18px] font-semibold text-ink";

export function CodeBoxes({ value, onChange, onDone, onOther, label, disabled }: {
  value: string;
  onChange(value: string): void;
  onDone(code: string): void;
  /** A paste that isn't a short code, such as a long one, handed over whole. */
  onOther(text: string): void;
  label: string;
  disabled?: boolean;
}) {
  const boxes = useRef<Array<HTMLInputElement | null>>([]);
  const want = useRef<number | null>(null);
  // Moves focus once the new value has rendered, so the clamp below sees it.
  const focus = (i: number) => { want.current = Math.min(i, SHORT_CODE_LENGTH - 1); };
  useEffect(() => {
    if (want.current === null) return;
    boxes.current[want.current]?.focus();
    want.current = null;
  });

  const put = (from: number, chars: string, keep = false, pasted = false) => {
    const next = (value.slice(0, from) + chars + (keep ? value.slice(from + chars.length) : "")).slice(0, SHORT_CODE_LENGTH);
    onChange(next);
    focus(from + chars.length);
    if ((next.length === SHORT_CODE_LENGTH || (pasted && next.length === OLD_LENGTH)) && !next.includes(" ")) onDone(next);
  };

  return (
    <div role="group" aria-label={label} className="flex justify-between gap-1.5">
      {Array.from({ length: SHORT_CODE_LENGTH }, (_, i) => (
        <input
          key={i}
          ref={(el) => { boxes.current[i] = el; }}
          value={value[i]?.trim() ?? ""}
          readOnly={disabled}
          aria-label={`${label} ${i + 1}`}
          inputMode="text"
          autoCapitalize="characters"
          autoComplete="one-time-code"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          onFocus={(e) => {
            if (i > value.length) focus(value.length);
            else e.currentTarget.select();
          }}
          onChange={(e) => {
            const chars = shortCodeChars(e.target.value.replace(value[i] ?? "", ""));
            if (chars) put(Math.min(i, value.length), chars, chars.length === 1);
            else onChange(value);
          }}
          onPaste={(e) => {
            e.preventDefault();
            const text = e.clipboardData.getData("text/plain").trim();
            const chars = text.toUpperCase().replace(/[\s-]/g, "");
            if (PASTED.test(chars)) put(0, chars, false, true);
            else onOther(text);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !isImeKey(e.nativeEvent) && value.length === OLD_LENGTH && !value.includes(" ")) return onDone(value);
            if (e.key !== "Backspace") return;
            e.preventDefault();
            const at = value[i]?.trim() ? i : i - 1;
            if (at < 0) return;
            // A cleared box mid-code holds a space, so the boxes after it keep their letters.
            onChange(`${value.slice(0, at)} ${value.slice(at + 1)}`.trimEnd());
            focus(at);
          }}
          className={`${BOX} outline-none focus:border-accent disabled:opacity-60`}
        />
      ))}
    </div>
  );
}
