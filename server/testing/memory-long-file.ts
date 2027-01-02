/** Made-up long memory files, the notes code of 1.0.351 beside today's, and a note-taker with a scripted model. */
import * as fs from "node:fs";
import { join } from "node:path";
import { testHome } from "./test-home.ts";
import * as current from "../workspace.ts";
import * as currentPass from "../memory-pass.ts";
import * as currentLookup from "../memory-lookup.ts";
import { DATA_DIR } from "../config.ts";
import { outdates } from "./outdated.ts";
import * as oldLookup from "./memory-lookup-1.0.351.ts";
import * as oldPass from "./memory-pass-1.0.351.ts";
import * as oldWorkspace from "./workspace-1.0.351.ts";

if (!DATA_DIR.startsWith(testHome())) throw new Error("Expected the test profile");
export const date = new Date(2026, 11, 22, 12).getTime();
export const topic = (id: string, name = current.OVERFLOW_FILE) => join(current.ensureWorkspace(id), "memory", name);
export const pathOf = (id: string) => join(current.ensureWorkspace(id), "MEMORY.md");
export const evidence = (id: string) => [current.memoryFileRaw(id), ...current.listMemoryTopics(id).filter(x => x.name !== current.REPLACED_FILE).map(x => current.readMemoryTopic(id, x.name))].join("\n");
export const filler = (count: number, from = 0) => Array.from({ length: count }, (_, i) => "- Gallery exhibit " + (i+from) + " (noted 2026-01-01)\n").join("");
export const nowCode = { w: current, p: currentPass, l: currentLookup };
const oldCode = { w: oldWorkspace, p: oldPass, l: oldLookup };
type Code = typeof nowCode | typeof oldCode;
export const prior = () => oldCode;
export function lookup(code: Code = nowCode) {
  return code.l.createMemoryLookup({ dataDir: testHome(), notesPath: () => undefined, clock: () => 0, now: () => date });
}
export const take = (db: ReturnType<typeof lookup>, id: string, q: string) => db.take(id, "private", undefined, q).join("");
export function rig(id: string, code: Code = nowCode, now = date) {
  const dataDir = join(testHome(), "audit-" + id);
  fs.mkdirSync(dataDir, { recursive: true });
  const events = new Set<(e: any) => void>();
  const threads = new Map<string, any[]>();
  const calls: string[] = [];
  const receipts: string[] = [];
  const bot = { id, name: "Museum" };
  const store = {
    onChange(cb: (e:any) => void) { events.add(cb); return () => events.delete(cb); },
    messagesFor: (t: string) => threads.get(t) ?? [],
    onActivePath: (_: string, ids: string[]) => new Set(ids),
    groupByThread: (t: string) => t === "room" ? { id: "gallery", memberIds: [id] } : undefined,
    botByThread: () => bot, bot: () => bot,
    appendMessage(t: string, row: any) {
      const message = { id: t + (threads.get(t)?.length ?? 0), at: now, ...row };
      threads.set(t, [...store.messagesFor(t), message]);
      if (row.tool?.ok) receipts.push(row.tool.spoken);
      for (const cb of events) cb({ type: "message", threadId: t, message });
      return message;
    },
  };
  let answer = async (_prompt: string) => "[]";
  let verdict = (_pair: string) => "no";
  let on = true;
  // SAFETY: the note-taker calls only the members the store above has.
  const create = () => code.p.createMemoryPass({ dataDir, store: store as never, enabled: () => on, busy: () => false, now: () => now,
    isRoomTask: (t: string) => t === "joined",
    generate: () => outdates(async (prompt: string) => { calls.push(prompt); return answer(prompt); }, (pair) => verdict(pair)) });
  let pass = create();
  const flush = async (thread = "private") => { pass.onSettled(id, thread, true); await pass.idle(); };
  const add = (text: string, thread = "private") => store.appendMessage(thread, { role: "user", kind: "text", text });
  return { calls, receipts, store, add, flush, dataDir,
    responder(fn: typeof answer) { answer = fn; },
    judge(fn: typeof verdict) { verdict = fn; },
    switchTo(next: boolean) { on = next; pass.onConfigChanged(); },
    async say(fact: string, replaces?: string, during?: () => void) {
      add(fact);
      answer = async () => { during?.(); return JSON.stringify([{ quote: fact, fact, replaces }]); };
      await flush();
    },
    restart() { pass.dispose(); pass = create(); },
    end() { pass.dispose(); },
  };
}
