import { decodeNamedCharacterReference } from "decode-named-character-reference";
import type { Extension } from "mdast-util-from-markdown";

const WINDOWS_PATH = /^[a-zA-Z]:[\\/]/;
const ESCAPE_OR_REFERENCE = /\\(?!\([^\\/()]*\)(?:[\\/]|$))([()<>])|&(?:#[xX]([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([a-zA-Z][a-zA-Z0-9]{0,30}));/g;

// In a drive path a backslash is a separator, also after a forward slash ("C:/bot\\.orbit" from
// os.path.join), so CommonMark would eat it before "." "_" "-". Only ( ) < > need escaping in a target,
// so "\\(" "\\)" "\\<" "\\>" are read as escapes, except a separator before a "(folder)"; character references decode as usual.
export const readPath = (target: string) =>
  target.replace(ESCAPE_OR_REFERENCE, (raw, escaped?: string, hex?: string, decimal?: string, name?: string) => {
    if (escaped) return escaped;
    if (name) return decodeNamedCharacterReference(name) || raw;
    const code = hex ? parseInt(hex, 16) : Number(decimal);
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : raw;
  });

export const windowsPathLinks: Extension = {
  exit: {
    resourceDestination(token) {
      const target = this.sliceSerialize(token).replace(/^<(.*)>$/, "$1");
      const node = this.stack.at(-1);
      if ((node?.type === "link" || node?.type === "image") && WINDOWS_PATH.test(target)) node.url = readPath(target);
    },
  },
};
