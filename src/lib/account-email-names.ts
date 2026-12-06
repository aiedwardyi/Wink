import type { UsageBoardAccount, UsageBoardEngine } from "./usage-board";

type Instance = { instanceId: string; snapshot: { authenticated?: boolean; account?: string } };

const NAMED = new Set(["claude", "codex", "grok"]);
const EMAIL = /^([^@\s]+)@[^@\s]+$/;

/** Settings only: the name an account shows there without a nickname, the part of its sign-in email before @.
 * The server name ("Claude 2") stays what bots, chat and labels use; a row with no known email keeps it here too. */
export function emailNames(engine: UsageBoardEngine | undefined, instances: readonly Instance[]): Map<string, string> {
  const names = new Map<string, string>();
  if (!engine || !NAMED.has(engine.engine)) return names;
  const local = new Map<string, string>();
  for (const account of engine.accounts) {
    if (account.credit || engine.duplicates?.includes(account.id) || ["signed-out", "signing-in", "unknown"].includes(account.signIn)) continue;
    const snapshot = instances.find((instance) => instance.instanceId === account.id)?.snapshot;
    const match = snapshot?.authenticated === true ? EMAIL.exec(snapshot.account?.trim() ?? "") : null;
    if (match) local.set(account.id, match[1]!);
  }
  // In board order, a later row with the same email part gets " 2", " 3"; nicknames on the engine are taken too.
  const assign = (nickname: (account: UsageBoardAccount) => string | null) => {
    const taken = new Set(engine.accounts.flatMap((account) => nickname(account)?.toLowerCase() ?? []));
    const out = new Map<string, string>();
    for (const account of engine.accounts) {
      const base = local.get(account.id);
      if (!base || nickname(account) !== null) continue;
      let name = base;
      for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} ${n}`;
      taken.add(name.toLowerCase());
      out.set(account.id, name);
    }
    return out;
  };
  for (const [id, name] of assign((account) => account.nickname)) names.set(id, name);
  // A nicknamed row's name for when its nickname is cleared, shown before the board catches up.
  for (const account of engine.accounts) {
    if (account.nickname === null || !local.has(account.id)) continue;
    names.set(account.id, assign((each) => each === account ? null : each.nickname).get(account.id)!);
  }
  return names;
}
