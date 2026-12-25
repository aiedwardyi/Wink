import { basename, extname } from "node:path";
import { inflateRawSync } from "node:zlib";

// a copy of a sign-in file is one too: "auth (1).json", "auth-backup.json", ".env.bak", "id_rsa.old"
const COPY = /(?:\s*\(\d+\)|[\s._-]+(?:copy|backup|bak|old|orig|save|복사본|사본)(?:[\s._-]*\d+)?|[\s._-]+\d{4}-?\d\d-?\d\d|~)$/;

export function original(name: string): string {
  let now = name.toLowerCase().trim().replace(/^copy of /, "");
  for (let before = ""; before !== now;) {
    before = now;
    now = now.replace(COPY, "");
    const ext = extname(now);
    now = now.slice(0, now.length - ext.length).replace(COPY, "") + ext;
  }
  return now;
}

const SECRET_NAMES = [
  /^(\.git-credentials|[._]netrc|\.npmrc|\.pypirc|\.?pgpass(\.conf)?|\.htpasswd|\.my\.cnf|\.s3cfg|\.boto|\.terraformrc|\.vault-token|\.dev\.vars(\..+)?|rclone\.conf|authorized_keys|antigravity-oauth-token.*)$/,
  /^(\.claude|oauth_creds|token|logins|msal_token_cache|accesstokens|google-services)\.json$|^(access_tokens|key[34]|keychain-\d+)\.db$|^msal_token_cache\.bin$/,
  /(^|[ ._-])credentials?(\.(json|toml|db|ya?ml|ini|csv|xml))?$/,
  /^client[_-]?secrets?([ ._-].*)?\.json$|(^|[ ._-])service[_-]?account([ _-]?key)?([ ._-][^.]*)?\.json$/,
  /^secrets?\.(ya?ml|json|toml|ini|properties|txt)$|^(chrome |google |firefox )?passwords?\.(json|txt|csv|xlsx?|docx?|md)$/,
  /^(.*[ ._-])?id_(rsa|dsa|ecdsa|ed25519)(_sk)?([ ._-][^.]*)?(\.(pem|ppk|key))?$/,
  /^(login data|web data|cookies)( for account)?(-journal|-wal|-shm)?$|^cookies\.sqlite(-wal|-shm)?$/,
  /^((.*[._-])?private([_-]?key)?|privkey|server)\.(pem|key)$|\.(p12|pfx|kdbx|jks|keystore|keychain|keychain-db)$/,
];
// process.env in a design or data file's title is an ordinary word; a file that starts as .env never is
const ENV_FILE = /^\.env(\.|\s|$)|\.env(rc)?(?![a-z])(?!.*\.(md|csv|tsv|xlsx?|docx?|pptx?|css|scss|less|svg|gif|webp|[cm]?[jt]sx?|py|html?|pdf|png|jpe?g)$)/;
const SECRET_FOLDERS = /^(\.ssh|\.aws|\.azure|\.gnupg|\.kube|legacy_credentials)$/;
const IN_FOLDER = /(^|\/)(\.docker\/config\.json|\.git\/config|(gh|github cli)\/hosts\.yml|(\.[^/]+|opencode|codex|grok|muse)\/auth\.json)$/;

/** A sign-in file by its whole name or folder, or a copy of one; ordinary words in a title are not. */
export function secretName(path: string): boolean {
  const parts = path.split(/[\\/]/).filter(Boolean).map(original);
  const name = parts.pop() ?? "";
  if (parts.some((folder) => SECRET_FOLDERS.test(folder))) return true;
  return [name, name.replace(/\.txt$/, "")].some((file) => ENV_FILE.test(file) || SECRET_NAMES.some((rule) => rule.test(file)) || IN_FOLDER.test(`${parts.at(-1) ?? ""}/${file}`));
}

/** auth.json is a sign-in file for some programs and a list of words for others: only what is in it tells. */
export const contentTells = (path: string) => /^(auth|tokens)\.json(\.txt)?$/.test(original(basename(path.replaceAll("\\", "/"))));

export function holdsToken(text: string): boolean {
  try {
    JSON.parse(text);
  } catch {
    return true;
  }
  // a sign-in's own names, or a value only a machine writes
  return /"(tokens|(access|refresh|id)_token|[^"]*api_?key)\\*"\s*:|"[\w.+\\/=-]{20,}"(?!\s*:)/i.test(text);
}

const BEGIN_KEY = "-----BEGIN [A-Z0-9 ]{0,60}PRIVATE KEY[A-Z ]{0,20}-----";
/** The same first line as a kubeconfig writes it, in base64. */
const BEGIN_KEY_64 = "LS0tLS1CRUdJTi(?:BQUklW|BSU0EgUFJJ|BFQyBQUklW|BPUEVOU1NI|BFTkNSWVBU)";
/** A private key itself; a guide that only quotes its first line has none. */
const KEY_BLOCK = new RegExp(`${BEGIN_KEY}(?:(?:[^\\S\\r\\n]|\\\\r)*(?:[\\r\\n]|\\\\n)(?:\\s|\\\\[rn])*[A-Za-z0-9+/=]{6,}(?=\\s|\\\\)|[^]{0,400}?[A-Za-z0-9+/=]{40,})|${BEGIN_KEY_64}`);
/** Reads the text a few times at most, whatever is in it, so no file can hold it up. */
export function holdsKeyBlock(text: string): boolean {
  if (KEY_BLOCK.test(text)) return true;
  const putty = text.search(/^PuTTY-User-Key-File-/m);
  return putty >= 0 && /^Private-Lines:/m.test(text.slice(putty));
}
/** Longer than anything KEY_BLOCK reads past a key's first line. */
export const KEY_TAIL = 600;

export type Reader = (at: number, length: number) => Promise<Buffer>;
/** A file as a zip's list tells it. */
export interface ZipFile {
  name: string;
  size: number;
  crc: number;
}
const INNER_MAX = 64 * 1024 * 1024;

/** The sign-in file a zip holds, by the same rules, or the bot's own notes as `notes` knows them, also in a zip inside it. Throws when its list can't be read. */
export async function secretInZip(read: Reader, size: number, notes: (files: ZipFile[]) => boolean, depth = 0): Promise<string | undefined> {
  const from = Math.max(0, size - 65_557);
  const tail = await read(from, size - from);
  let end = tail.length - 22;
  while (end >= 0 && !(tail.readUInt32LE(end) === 0x06054b50 && end + 22 + tail.readUInt16LE(end + 20) === tail.length)) end--;
  if (end < 0) throw new Error("the zip can't be read.");
  const length = tail.readUInt32LE(end + 12), offset = tail.readUInt32LE(end + 16);
  const start = from + end - length;
  // bytes put before the first entry shift every offset
  const shift = start - offset;
  if (shift < 0 || length > INNER_MAX) throw new Error("the zip can't be read.");
  const list = await read(start, length);
  const files: ZipFile[] = [];
  for (let at = 0; at < list.length;) {
    if (at + 46 > list.length || list.readUInt32LE(at) !== 0x02014b50) throw new Error("the zip can't be read.");
    const nameEnd = at + 46 + list.readUInt16LE(at + 28);
    const name = list.toString("utf8", at + 46, nameEnd);
    files.push({ name, size: list.readUInt32LE(at + 24), crc: list.readUInt32LE(at + 16) });
    if (!/[\\/]$/.test(name) && (secretName(name) || /\.ppk$/i.test(name))) return name;
    if (contentTells(name) || /\.zip$/i.test(name)) {
      const local = shift + list.readUInt32LE(at + 42), packed = list.readUInt32LE(at + 20), method = list.readUInt16LE(at + 10);
      if (depth > 2 || packed > INNER_MAX || (method !== 0 && method !== 8) || (list.readUInt16LE(at + 8) & 1) !== 0) return name;
      const head = await read(local, 30);
      const body = await read(local + 30 + head.readUInt16LE(26) + head.readUInt16LE(28), packed);
      const bytes = method === 0 ? body : inflateRawSync(body, { maxOutputLength: INNER_MAX });
      if (contentTells(name)) {
        if (holdsToken(bytes.toString("utf8"))) return name;
      } else {
        const inner = await secretInZip(async (pos, count) => bytes.subarray(pos, pos + count), bytes.length, notes, depth + 1);
        if (inner) return inner;
      }
    }
    at = nameEnd + list.readUInt16LE(at + 30) + list.readUInt16LE(at + 32);
  }
  return notes(files) ? "the bot's own notes" : undefined;
}
