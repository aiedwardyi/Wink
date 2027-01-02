type EmailNameAccount = {
  id: string;
  number: number;
  nickname: string | null;
  signIn: string;
  credit?: true;
};

type EmailNameEngine = {
  engine: string;
  accounts: readonly EmailNameAccount[];
  duplicates?: readonly string[];
};

type Instance = { instanceId: string; snapshot: { authenticated?: boolean; account?: string } };

const NAMED = new Set(["claude", "codex", "grok", "gemini"]);
const EMAIL = /^([^@\s]+)@[^@\s]+$/;

/** Usage rows in Settings and the quick view: the name an account shows there without a nickname, the part of its sign-in
 * email before @. The server name ("Claude 2") stays what bots, chat and labels use; a row with no known email keeps it here too. */
export function emailNames(engine: EmailNameEngine | undefined, instances: readonly Instance[]): Map<string, string> {
  const names = new Map<string, string>();
  if (!engine || !NAMED.has(engine.engine)) return names;
  const local = new Map<string, string>();
  // A part two accounts share carries each one's slot number (the N of "Claude N") on every such row, so a name never
  // passes to another account when one signs out or is still being checked: an account whose email is still known counts
  // here even while it shows no name. A name another row's nickname has takes the slot number too; if that is taken as
  // well, the row keeps the board name.
  const shared = new Map<string, number>();
  for (const account of engine.accounts) {
    if (account.credit || engine.duplicates?.includes(account.id)) continue;
    const snapshot = instances.find((instance) => instance.instanceId === account.id)?.snapshot;
    const base = EMAIL.exec(snapshot?.account?.trim() ?? "")?.[1];
    if (!base) continue;
    shared.set(base.toLowerCase(), (shared.get(base.toLowerCase()) ?? 0) + 1);
    if (snapshot!.authenticated === true && !["signed-out", "signing-in", "unknown"].includes(account.signIn)) local.set(account.id, base);
  }
  for (const account of engine.accounts) {
    const base = local.get(account.id);
    if (!base) continue;
    const taken = new Set(engine.accounts.flatMap((other) => other !== account && other.nickname !== null ? [other.nickname.toLowerCase()] : []));
    const name = [...shared.get(base.toLowerCase())! < 2 ? [base] : [], `${base} ${account.number}`].find((each) => !taken.has(each.toLowerCase()));
    if (name) names.set(account.id, name);
  }
  return names;
}
