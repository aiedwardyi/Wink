// Shell-command tries: a test, build, lint or typecheck run that failed, run again in the same chat after the bot changed files, is one try.
// Commands match on a key for their whole text; rows keep only the short scrubbed name.
// A pass/fail flip with no change between is NO-READING. event() only updates memory; rows are saved after it returns.
import type { RuntimeEvent } from "./contracts.ts";
import { saveTry } from "./tries.ts";
import type { TryResult } from "./tries-read.ts";

const KEPT_CHATS = 200;
const KEPT_COMMANDS = 50;
const KEPT_WRITES = 256;
const FILES = 32;

interface Command { pass: boolean; mark: number; open?: { episode: string; tries: number } }
interface Chat { writes: string[]; dropped: number; commands: Map<string, Command> }
interface CommandTriesDeps {
  /** the bot, the chat it shows in, its bound folder and model; undefined for a thread whose tries are not kept */
  context(threadId: string): { bot: string; chat: string; project: string; model: string } | undefined;
  log?(line: string): void;
}

const touch = <K, V>(map: Map<K, V>, key: K, value: V, max: number) => {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value!);
};

export function createCommandTries(deps: CommandTriesDeps) {
  const chats = new Map<string, Chat>(), saving = new Set<Promise<void>>();
  const event = (event: RuntimeEvent) => {
    if (event.type !== "item.completed" || event.itemType !== "tool" || !event.shell && !(event.ok && event.writes?.length)) return;
    const chat: Chat = chats.get(event.threadId) ?? { writes: [], dropped: 0, commands: new Map() };
    touch(chats, event.threadId, chat, KEPT_CHATS);
    if (!event.shell) {
      chat.writes.push(...event.writes!);
      if (chat.writes.length > KEPT_WRITES) chat.dropped += chat.writes.splice(0, chat.writes.length - KEPT_WRITES).length;
      return;
    }
    const { command, key, exitCode } = event.shell, pass = exitCode === 0, last = chat.commands.get(key);
    const next: Command = { pass, mark: chat.dropped + chat.writes.length, ...last?.open ? { open: last.open } : {} };
    touch(chat.commands, key, next, KEPT_COMMANDS);
    const opened = () => (next.open ??= { episode: event.itemId ?? event.eventId, tries: 0 });
    if (!last) {
      if (!pass) opened();
      return;
    }
    const files = [...new Set(chat.writes.slice(Math.max(0, last.mark - chat.dropped)))].slice(0, FILES);
    let result: TryResult | undefined;
    if (!files.length) result = last.pass === pass ? undefined : "NO-READING";
    else if (last.open) result = pass ? "HIT" : "MISS";
    if (!pass) opened();
    if (!result) return;
    const open = opened();
    open.tries++;
    if (pass) delete next.open;
    const about = deps.context(event.threadId);
    if (!about) return;
    const saved = saveTry({
      ts: new Date().toISOString(), bot: about.bot, chat: about.chat, runId: event.itemId ?? event.eventId, episode: open.episode, try: open.tries,
      expected: "pass", got: pass ? "pass" : "fail", fixed: result === "HIT", status: "completed", files,
      project: about.project, kind: "test", check: command, result, model: about.model, evidence: `${command} -> exit ${exitCode}`,
    }, deps.log);
    saving.add(saved);
    void saved.finally(() => saving.delete(saved));
  };
  return { event, settled: () => Promise.all([...saving]).then(() => {}) };
}
