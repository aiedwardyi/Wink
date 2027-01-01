import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { z } from "zod";

import { leavesOut, leftUntranslated, mayBeInBoth, needsTranslation, onlyRepeats, readersHalf, saysNothingNew, translationNames } from "../../shared/message-language.ts";
import type { BotAccounts } from "../bot-accounts.ts";
import type { ProviderInstance } from "../contracts.ts";
import { usageLimitFromError } from "../drivers/rate-limits.ts";
import { PaymentRequired, SignInRequired } from "../drivers/engine-errors.ts";
import type { ProviderRegistry } from "../harness/registry.ts";
import { json, readBody } from "../http-helpers.ts";
import type { Store } from "../store.ts";
import { committedRoomText, roomEntry, roomPeople, roomTranslations } from "./db.ts";
import { joinedEntries, joinedEntry, joinedRoom, joinedTranslations } from "./joined.ts";
import { respellsName } from "./name-spelling.ts";
import { teamBots } from "./team-bots.ts";
import { protectTranslationNames, UnusableAnswer } from "./translation-names.ts";

const ROUTE = /^\/api\/(joined\/)?rooms\/([\w-]{1,64})(?:\/entries\/([\w-]{1,64}))?\/translate$/;
const TIMEOUT_MS = 30_000;
const SYSTEM = "You translate chat messages.";
const GEMINI_MODEL = "gemini-3.5-flash-lite";
type TextEngine = Pick<ProviderInstance, "driverKind" | "enabled" | "generateText"> & Partial<Pick<ProviderInstance, "models">>;
type AskFailure = "busy" | "limit" | "refused" | "timeout" | "cut-off" | "error";
/** One ask that gave nothing to show. "waiting" is still unanswered. */
type Try = { ai: string; code: AskFailure | UnusableAnswer["code"] | "waiting" };
interface AskRules {
  /** What to ask once an answer could not be shown. */
  retryPrompt?: string;
  /** The text to show, or throws UnusableAnswer. */
  accept?: (answer: string, retried: boolean) => string;
  tries?: Try[];
}
type Generator = (prompt: string, signal: AbortSignal, rules?: AskRules) => Promise<string>;
type Engine = { ai: string; ask: (prompt: string, signal: AbortSignal) => Promise<string> };

class AskError extends Error {
  readonly code: AskFailure;
  constructor(code: AskFailure) {
    super("translation failed");
    this.code = code;
  }
}

export function translationInstances(registry: Pick<ProviderRegistry, "instances" | "get" | "describeSaved" | "accountBlocked">, accounts: Pick<BotAccounts, "mainAccount">): ProviderInstance[] {
  const saved = registry.describeSaved();
  return registry.instances().filter((instance) => !instance.account && instance.enabled).flatMap((profile) => {
    const main = accounts.mainAccount(profile.instanceId);
    const instance = main === null ? undefined : main ? registry.get(main.id) : profile;
    const snapshot = saved.find((row) => row.instanceId === instance?.instanceId)?.snapshot;
    return instance && !registry.accountBlocked(instance.instanceId) && snapshot?.state === "available" && snapshot.authenticated !== false ? [instance] : [];
  });
}

function codexModel(instance: TextEngine): string | undefined {
  const options = instance.models?.options.filter((option) => !option.custom && !option.id.includes("::")) ?? [];
  return ["nano", "mini", "luna"].map((name) => options.find((option) => option.id.includes(name))?.id).find(Boolean)
    ?? options.find((option) => option.id === instance.models?.default)?.id ?? options[0]?.id;
}

function httpFailure(status: number, body: string): AskFailure {
  if (status === 401 || status === 403 || /API_KEY_INVALID|API key/i.test(body)) return "refused";
  return status === 429 ? "limit" : status >= 500 ? "busy" : "error";
}

function askFailure(error: Error): AskFailure {
  if (error instanceof AskError) return error.code;
  if (/\b(?:502|503|529)\b|overloaded|service unavailable/i.test(error.message)) return "busy";
  if (usageLimitFromError(error, true)) return "limit";
  if (error instanceof SignInRequired || error instanceof PaymentRequired) return "refused";
  return /timed out/i.test(error.message) ? "timeout" : "error";
}

/** Every AI that can translate, in the order they are asked. */
function translationEngines(key: string | undefined, instances: readonly TextEngine[], fetchFn: typeof fetch): Engine[] {
  const rank = (instance: TextEngine) => instance.driverKind === "claudeAgent" ? 0 : instance.driverKind === "codex" ? 1 : 2;
  const engines: Engine[] = instances.filter((instance) => instance.enabled && instance.generateText && (instance.driverKind !== "codex" || codexModel(instance)))
    .sort((a, b) => rank(a) - rank(b)).map((engine) => {
      const options = { timeoutMs: TIMEOUT_MS, ephemeral: true, lean: true, system: SYSTEM };
      const model = engine.driverKind === "codex" ? codexModel(engine) : undefined;
      return { ai: engine.driverKind, ask: (prompt, signal) => engine.generateText!(prompt, model ? { ...options, signal, model } : { ...options, signal }) };
    });
  if (!key?.trim()) return engines;
  return [{ ai: "geminiKey", ask: async (prompt, signal) => {
    const response = await fetchFn(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key.trim() },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { temperature: 0.2, maxOutputTokens: 4096 } }),
      signal,
    });
    if (!response.ok) throw new AskError(httpFailure(response.status, await response.text()));
    const data = await response.json() as { candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }> };
    const candidate = data.candidates?.[0];
    if (candidate?.finishReason && candidate.finishReason !== "STOP") throw new AskError("cut-off");
    return (candidate?.content?.parts ?? []).filter((part) => !part.thought).map((part) => part.text ?? "").join("");
  } }, ...engines];
}

/**
 * Asks until an answer can be shown. An unusable answer or a busy AI gets one more ask, then the next AI is asked;
 * any other error goes straight to the next AI.
 * @public
 */
export function translationGenerator(key: string | undefined, instances: readonly TextEngine[], fetchFn: typeof fetch = fetch): Generator | null {
  const engines = translationEngines(key, instances, fetchFn);
  if (!engines.length) return null;
  return async (prompt, signal, { retryPrompt = prompt, accept = (answer: string) => answer, tries = [] } = {}) => {
    let retried = false;
    for (const { ai, ask } of engines) for (let asks = 0; asks < 2; asks++) {
      signal.throwIfAborted();
      const current: Try = { ai, code: "waiting" };
      tries.push(current);
      try {
        const answer = (await ask(retried ? retryPrompt : prompt, signal)).replace(/\r\n?/g, "\n").trim();
        if (!answer) throw new UnusableAnswer("empty");
        const text = accept(answer, retried);
        tries.pop();
        return text;
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof UnusableAnswer) {
          current.code = error.code;
          retried = true;
        } else {
          current.code = error instanceof Error ? askFailure(error) : "error";
          if (current.code !== "busy") break;
        }
      }
    }
    throw new Error("translation failed");
  };
}

const verdict = (lang: Lang) => ` Prefix each full translation with one line, [[same]] only if the original ${lang === "ko" ? "Korean" : "English"} already says everything including actions, negations, people, numbers, dates and conditions, otherwise [[new]].`;

function promptFor(text: string, lang: Lang, check: boolean, hidden = false): string {
  const names = hidden ? "Each name_ element stands for a person's name. Keep every one, unchanged and in its place."
    : "Copy each name_ element exactly once with its tags and enclosed name unchanged.";
  return `Translate the chat message between the <message> tags into ${lang === "ko" ? "Korean" : "English"}. Reply with only the translation.${check ? verdict(lang) : ""} Keep names, @mentions, code, links, numbers, emoji and line breaks as they are. Never translate, transliterate or romanize people's names. ${names}\n<message>\n${text}\n</message>`;
}

/** Several messages in one ask; `mark` keeps a message from closing its own tag. */
function promptForSeveral(texts: readonly string[], lang: Lang, mark: string, check: boolean): string {
  const messages = texts.map((text, index) => `<m_${mark}_${index}>\n${text}\n</m_${mark}_${index}>`).join("\n");
  return `Translate each chat message between its <m_${mark}_N> tags into ${lang === "ko" ? "Korean" : "English"}. Reply with only the translations, each inside its message's own tags.${check ? verdict(lang) : ""} Keep names, @mentions, code, links, numbers, emoji and line breaks as they are. Never translate, transliterate or romanize people's names. Copy each name_ element exactly once with its tags and enclosed name unchanged.\n${messages}`;
}

/** The verdict as asked for, or in small letters on a line of its own. New or Same without double brackets can be the translation's own first word. */
const MARK = /^["'*`_]*\[\[ *(same|new) *\]\]["'*`_:]*/i, BARE = /^\[?(same|new)\]? *(?=\n)/;

/** A bare one that is the message's own first line stays, unless that line follows again. */
function splitMark(answer: string, message: string): { mark?: string; body: string } {
  const bare = MARK.test(answer) ? null : BARE.exec(answer);
  const [all = "", mark] = bare ?? MARK.exec(answer) ?? [];
  const body = answer.slice(all.length).trim(), own = message.trim().split(/\r?\n/, 1)[0]!.trim();
  if (bare && all.trim() === own && BARE.exec(body)?.[0].trim() !== own) return { body: answer.trim() };
  return { mark: mark?.toLowerCase(), body };
}

const holdsName = (text: string, name: string) => protectTranslationNames(text, [name]).hasNames;

/** Someone is named only outside the reader's half. The one name that opens the message calls to both halves. */
function namesSomeoneElse(message: string, translation: string, half: string, names: readonly string[]): boolean {
  const named = [...new Set(names)].filter((name) => holdsName(message, name) || holdsName(translation, name));
  const missing = named.filter((name) => !holdsName(half, name) && !respellsName(name, half, ""));
  const start = message.replace(/^[^\p{L}\p{N}]+/u, "");
  return missing.length > 0 && !(named.length === 1 && (start.startsWith(named[0]!) || respellsName(named[0]!, start.split(/\s/, 1)[0]!, "")));
}

const pending = new Map<string, Promise<string>>();
const active = new Set<Promise<string>>();
const lettersOf = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, "");
/** What someone chose for a line while it is being asked. */
const chosen = new WeakMap<Promise<string>, boolean>();
/** Starts a line's own ask before its turn. */
const starts = new WeakMap<Promise<string>, () => void>();

/** One server.log line per tap that met a failure: codes only, never the message, a name or the AI's own words. */
function logTries(lang: string, tries: readonly Try[], started: number, code?: Try["code"]): void {
  if (code || tries.length) console.warn(`[room-translate] ${JSON.stringify({ result: code ? "failed" : "recovered", lang, code, ms: Date.now() - started, tries })}`);
}

function generateOnce(key: string, lang: string, generate: (signal: AbortSignal, tries: Try[]) => Promise<string>, save: (text: string) => void): Promise<string> {
  const earlier = pending.get(key);
  if (earlier) return earlier;
  const controller = new AbortController();
  const started = Date.now();
  const tries: Try[] = [];
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new AskError("timeout")); }, TIMEOUT_MS);
  });
  const work = (async () => {
    while (active.size >= 2) await Promise.race([timeout, ...[...active].map((call) => call.then(() => {}, () => {}))]);
    controller.signal.throwIfAborted();
    const call = Promise.resolve().then(() => generate(controller.signal, tries));
    active.add(call);
    try {
      const text = await call;
      controller.signal.throwIfAborted();
      save(text);
      return text;
    } finally { active.delete(call); }
  })();
  const reply = Promise.race([work, timeout]).finally(() => clearTimeout(timer));
  pending.set(key, reply);
  void reply.then(() => logTries(lang, tries, started), (error: { status?: number }) => {
    if (error.status !== 404) logTries(lang, tries, started, error instanceof AskError ? error.code : tries.at(-1)?.code ?? "error");
  });
  // A provider ignoring abort still occupies its slot and line until it settles.
  void work.then(() => pending.delete(key), () => pending.delete(key));
  return reply;
}

type Lang = "en" | "ko";
interface RoomLine { text: string; at: number; author: { kind: string; id: string; name: string } }
interface RouteDeps {
  store: Pick<Store, "groups"> & Partial<Pick<Store, "row" | "bot">>; instances: readonly TextEngine[] | (() => readonly TextEngine[]); key?: string; hostName?: string;
}

/** One hosted or joined room as this PC holds it. */
function translatedRoom(deps: RouteDeps, roomId: string, joined: boolean) {
  const store = joined ? joinedTranslations : roomTranslations;
  const held = () => joined ? joinedRoom(roomId) !== null : deps.store.groups.some((group) => group.hosted?.roomId === roomId);
  const local = (entryId: string) => !joined && entryId.startsWith("m-");
  const entry = (entryId: string): RoomLine | null => {
    if (!local(entryId)) return joined ? joinedEntry(roomId, entryId) : roomEntry(roomId, entryId);
    const group = deps.store.groups.find((group) => group.hosted?.roomId === roomId);
    const message = group && deps.store.row?.(group.threadId, entryId.slice(2));
    return message?.role === "bot" && message.kind === "text" && message.from && !message.summarized && !message.queued && !message.quick && !message.comm
      ? { text: committedRoomText("bot", message.text ?? ""), at: message.at, author: message.author ?? { kind: "bot" as const, id: message.from.botId, name: message.from.name } } : null;
  };
  return {
    held,
    auto: () => store.autoSince(roomId),
    /** A joined room's times are its host's, so its newest line marks the start there; with none here yet it is now. */
    setAuto: (on: boolean) => store.setAuto(roomId, !on ? null : joined ? joinedEntries(roomId, 1)[0]?.at ?? Date.now() : Date.now()),
    /** Someone else's lines among `ids`, each with what is saved for it. */
    lines(ids: readonly string[], lang: Lang) {
      const room = joined ? joinedRoom(roomId) : null;
      const names = room ? [room.me.name, room.state?.host ?? "", ...(room.state?.people.map((person) => person.name) ?? [])]
        : [deps.hostName ?? "", ...roomPeople(roomId).map((person) => person.name)];
      const group = !room && deps.store.groups.find((group) => group.hosted?.roomId === roomId);
      const bots = group ? [...group.memberIds.flatMap((id) => deps.store.bot?.(id)?.name ?? []), ...teamBots(roomId).map((bot) => bot.name)]
        : [...room?.state?.bots ?? [], ...room?.state?.teamBots ?? []].map((bot) => bot.name);
      return ids.flatMap((id) => {
        const line = entry(id);
        const own = room ? line?.author.kind === "person" && line.author.id === room.me.id || Boolean(room.me.host) && line?.author.kind === "host"
          : line?.author.kind !== "person" && line?.author.kind !== "bot";
        if (!line?.text || own) return [];
        const protectedNames = protectTranslationNames(line.text, [...names, line.author.name]);
        // Older cached translations did not enforce exact name spelling.
        const namedLang = protectedNames.hasNames ? `${lang}:names-v1:${protectedNames.cacheKey}` : lang;
        const both = line.author.kind === "bot" && mayBeInBoth(protectedNames.without(line.text));
        const checkedLang = both ? `${namedLang}:both-v3` : namedLang;
        const cacheLang = local(id) ? `${checkedLang}:text:${createHash("sha256").update(line.text).digest("hex")}` : checkedLang;
        const words = translationNames(line.text, [...names, line.author.name, ...bots]);
        const untranslated = (text: string) => leftUntranslated(words.without(), words.without(text), lang);
        const saved = () => {
          const row = store.saved(roomId, id, cacheLang);
          // Older versions saved an answer that was still the source; the next save replaces it.
          return row && !untranslated(row.text) ? row : undefined;
        };
        const key = `${joined ? "joined/" : "host/"}${roomId}/${id}/${cacheLang}`;
        const same = () => held() && entry(id)?.text === line.text;
        let unchanged = 0;
        /** The text to show, or throws UnusableAnswer. */
        const usable = (answer: string, retried = false): string => {
          const text = protectedNames.restore(answer, retried);
          if (untranslated(text)) {
            if (lettersOf(text) === lettersOf(line.text)) unchanged++;
            throw new UnusableAnswer("untranslated");
          }
          return text;
        };
        return [{
          id, line, lang, saved, names: protectedNames, key, same, both, usable,
          foreign: () => needsTranslation(words.without(), lang, protectedNames.without(line.text)),
          /** What Auto may show. A message that says it all in both languages is its own translation. */
          usableByAuto(answer: string, retried = false): string {
            const { mark, body } = splitMark(answer, line.text);
            if (!body) throw new UnusableAnswer("empty");
            const text = usable(body, retried);
            const said = protectedNames.without(text), written = protectedNames.without(line.text);
            const repeats = both && onlyRepeats(said, written);
            if (repeats && mark !== "same" && leavesOut(said, written)) throw new UnusableAnswer("untranslated");
            if (!both || !(repeats || mark === "same" && saysNothingNew(said, written, lang))) return text;
            return namesSomeoneElse(line.text, text, readersHalf(line.text, lang, protectedNames.without), [...names, line.author.name]) ? text : line.text;
          },
          /** The AI gave this line back as it was, also when asked again: saved as its own translation, so Auto leaves it. */
          asIs() {
            const row = store.saved(roomId, id, cacheLang);
            return row?.text === line.text && (!both || row.lang === cacheLang);
          },
          keepAsIs() {
            if (unchanged > 1 && same() && !saved()) store.save(roomId, id, cacheLang, line.text);
          },
          /** False when the line went or changed meanwhile. */
          keep(text: string): boolean {
            if (!same()) return false;
            if (!saved()) store.save(roomId, id, cacheLang, text, chosen.get(pending.get(key)!) ?? true);
            return true;
          },
          show(shown: boolean) {
            const row = saved();
            const asked = pending.get(key);
            if (!row && asked) chosen.set(asked, shown);
            if (!row && asked && shown) starts.get(asked)?.();
            if (row && row.shown !== Number(shown)) store.show(roomId, id, row.lang, shown);
          },
        }];
      });
    },
  };
}

type Ask = ReturnType<ReturnType<typeof translatedRoom>["lines"]>[number];

const notFound = () => Object.assign(new Error("not found"), { status: 404 });

/** Whether a line nobody tapped at first is still to be asked, now that its turn has come. */
const stillWanted = (ask: Ask, auto: (ask: Ask) => boolean) => ask.same() && (auto(ask) || chosen.get(pending.get(ask.key)!) === true);

/** `auto`: nobody tapped for this line, so look again when its turn comes. */
function translateOne(ask: Ask, generate: Generator, auto?: (ask: Ask) => boolean, key = ask.key): Promise<string> {
  return generateOnce(key, ask.lang, async (signal, tries) => {
    const saved = auto && ask.saved();
    if (saved) return saved.text;
    if (auto && !stillWanted(ask, auto)) throw notFound();
    const check = Boolean(auto && ask.both);
    return generate(promptFor(ask.names.text, ask.lang, check), signal, {
      retryPrompt: ask.names.hasNames ? promptFor(ask.names.hiddenText, ask.lang, check, true) : undefined,
      accept: check ? ask.usableByAuto : ask.usable,
      tries,
    });
  }, (text) => {
    if (!ask.keep(text)) throw notFound();
  });
}

/** Lines nobody tapped: one ask for all of them. A failed ask leaves its lines as they were. */
async function translateSeveral(asks: readonly Ask[], generate: Generator, auto: (ask: Ask) => boolean): Promise<void> {
  const fresh = asks.filter((ask) => !pending.has(ask.key));
  const running = asks.flatMap((ask) => pending.get(ask.key) ?? []);
  if (fresh.length === 1) await translateOne(fresh[0]!, generate, auto).finally(fresh[0]!.keepAsIs).catch(() => {});
  if (fresh.length > 1) {
    const mark = randomBytes(4).toString("hex");
    const got = new Map<Ask, string>();
    // Looked at again when its turn comes: only these go into the question, and with none left nothing is asked.
    let due: Ask[] = [];
    const check = fresh.some((ask) => ask.both);
    const whole = generateOnce(`several/${mark}`, fresh[0]!.lang, async (signal, tries) => (due = fresh.filter((ask) => !ask.saved() && stillWanted(ask, auto))).length === 0 ? "" : generate(promptForSeveral(due.map((ask) => ask.names.text), fresh[0]!.lang, mark, check), signal, {
      accept: (answer) => {
        for (const [, index, text] of answer.matchAll(new RegExp(`<m_${mark}_(\\d+)>([\\s\\S]*?)</m_${mark}_\\1>`, "g"))) {
          const ask = due[Number(index)];
          try { if (ask && text!.trim()) got.set(ask, (check ? ask.usableByAuto : ask.usable)(text!.trim())); } catch { /* asked again on its own below */ }
        }
        if (!got.size) throw new UnusableAnswer("untranslated");
        return answer;
      },
      tries,
    }), () => { for (const [ask, text] of got) ask.keep(text); });
    // A tap or another device waits for these asks instead of starting its own. A line left out is asked again, one by one.
    let last: Promise<unknown> = whole;
    for (const ask of fresh) {
      const before = last;
      let start!: () => void;
      const tapped = new Promise<void>((resolve) => { start = resolve; });
      const one = whole.then(async () => got.get(ask) ?? Promise.race([before, tapped]).then(() => translateOne(ask, generate, auto, `again/${ask.key}`))).finally(ask.keepAsIs);
      last = Promise.allSettled([before, one]);
      pending.set(ask.key, one);
      starts.set(one, start);
      void one.catch(() => {}).then(() => { if (pending.get(ask.key) === one) pending.delete(ask.key); });
    }
    await last;
  }
  await Promise.allSettled(running);
}

const lang = z.enum(["en", "ko"]);
const switchBody = z.object({ auto: z.boolean() });
const linesBody = z.object({ lang, ids: z.array(z.string().regex(/^[\w-]{1,64}$/)).max(100), auto: z.boolean().optional() });
const shownBody = z.object({ lang, shown: z.boolean() });
const askBody = z.object({ lang });

export async function translateRoute(req: IncomingMessage, res: ServerResponse, method: string, path: string, deps: RouteDeps): Promise<boolean> {
  const route = ROUTE.exec(path);
  if (!route) return false;
  const [, joined, roomId = "", entryId] = route;
  const room = translatedRoom(deps, roomId, Boolean(joined));
  if (!room.held() || !(method === "POST" || method === "PUT" || (method === "GET" && !entryId))) { json(res, 404, { error: "not found" }); return true; }
  const generate = translationGenerator(deps.key, typeof deps.instances === "function" ? deps.instances() : deps.instances);
  const status = () => ({ available: generate !== null, auto: room.auto() === null ? undefined : true });
  if (method === "GET") { json(res, 200, status()); return true; }
  if (entryId && !room.lines([entryId], "en").length) { json(res, 404, { error: "not found" }); return true; }
  try {
    const body = await readBody(req);
    const bad = () => { json(res, 400, { error: "bad request" }); return true; };
    if (!entryId && method === "PUT") {
      const sent = switchBody.safeParse(body);
      if (!sent.success) return bad();
      if (!room.held()) { json(res, 404, { error: "not found" }); return true; }
      room.setAuto(sent.data.auto);
      json(res, 200, status());
      return true;
    }
    if (!entryId) {
      const sent = linesBody.safeParse(body);
      if (!sent.success) return bad();
      const { ids, lang, auto } = sent.data;
      const since = generate ? room.auto() : null;
      const lines = room.lines(ids, lang);
      const wanted = since === null ? [] : lines.filter((ask) => ask.line.at > since && !ask.saved() && ask.foreign() && !ask.asIs());
      if (auto && generate && wanted.length) await translateSeveral(wanted, generate, (ask) => ask.line.at > (room.auto() ?? Infinity));
      const saved = lines.flatMap((ask) => {
        const row = ask.saved();
        return row && row.shown !== null ? [[ask.id, { text: row.text, shown: row.shown === 1 }] as const] : [];
      });
      json(res, 200, { lines: Object.fromEntries(saved), wanted: auto ? undefined : wanted.map((ask) => ask.id) });
      return true;
    }
    const shown = method === "PUT" ? shownBody.safeParse(body) : null;
    const sent = shown ?? askBody.safeParse(body);
    if (!sent.success) return bad();
    const [ask] = room.lines([entryId], sent.data.lang);
    if (!room.held() || !ask) { json(res, 404, { error: "not found" }); return true; }
    if (shown?.success) {
      ask.show(shown.data.shown);
      json(res, 200, {});
      return true;
    }
    const cached = ask.saved();
    ask.show(true);
    if (!cached && !generate) { json(res, 503, { error: "translation unavailable" }); return true; }
    const text = cached?.text ?? await translateOne(ask, generate!);
    // Auto was asking when the tap came, and left the line as it is
    json(res, 200, { text: ask.both && text === ask.line.text ? await translateOne(ask, generate!, undefined, `tapped/${ask.key}`) : text });
  } catch (error) {
    const status = (error as { status?: number }).status;
    json(res, status === 400 || status === 413 || status === 404 ? status : 502, { error: status === 404 ? "not found" : status === 400 || status === 413 ? "bad request" : "translation failed" });
  }
  return true;
}
