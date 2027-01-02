import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { z } from "zod";
import { lessonNote, lessonNoteLine } from "../shared/lesson-note.ts";
import { readJsonFile, writeFileAtomic } from "./atomic.ts";
import { allLessons, lessonDay, putLessons, savedLessons, type GroupLesson, type LessonTurn } from "./group-lessons.ts";
import { cutText } from "./group-steps.ts";
import { json, readBody } from "./http-helpers.ts";
import type { LessonAnswer } from "./owner-search.ts";
import { redactSecretsInText } from "./redact.ts";
import { loadedMemory, memoryFileRaw, rawRevision, saveMemoryFile, workspaceDir } from "./workspace.ts";

// eslint-disable-next-line no-control-regex
const BREAKS = /[\s\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g;
// zero-width spaces; U+200D stays, as it joins emoji
const UNSEEN = /[\u200b\u2060\ufeff]/g;
const oneLine = (text: string, limit: number) => cutText(redactSecretsInText(text.replace(UNSEEN, "").replace(BREAKS, " ").trim()), limit);

/** No "(from" or "(noted" in it reads as Wink's own stamp. */
const unstamped = (text: string) => text.replace(/(?:[\p{Ps}<＜][\s\p{DI}]*)+(?=(?:from|noted)\b)/giu, "");
/** One plain line: no list or heading mark opens it. */
const clean = (text: string) => unstamped(oneLine(text, 200)).replace(/^(?:(?:[-*+>]|#{1,6})\s+)+/, "").trim();
const cleanName = (name: string) => unstamped(oneLine(name, 60)).replace(/[(),]/g, " ").replace(/\s+/g, " ").trim() || "Someone";

const words = (text: string) => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");
/** Tells signs and emoji apart, but not capitals or a last full stop. */
const signs = (text: string) => text.toLowerCase().replace(/(?<=[\p{L}\p{N}])[.。]$/u, "");
/** The bot copies a line back with or without its mark, quotes and stamp. */
const named = (text: string, line: string, stamp: string) => [words(line), words(line + stamp)].includes(words(text));

type LessonInput = { lesson?: unknown; replaces?: unknown; who?: unknown };

/** Keeps, changes or drops a line; answers with what the bot hears. */
export function saveLesson(turn: LessonTurn, input: LessonInput, now = Date.now()): string {
  try {
    return changeLessons(turn, input, now);
  } catch (error) {
    console.warn("a group's lesson could not be saved", error);
    return "This could not be kept this time. Do it in this answer only, and say so.";
  }
}

function changeLessons(turn: LessonTurn, input: LessonInput, now: number): string {
  const { roomId, botId, notesOf, owner, people } = turn;
  const lessons = savedLessons(roomId);
  const line = clean(String(input.lesson ?? ""));
  const replaces = String(input.replaces ?? "").trim();
  const old = replaces ? lessons.find((each) => each.botId === botId && named(replaces, each.line, ` ${each.person.name} ${lessonDay(each.at)}`)) : undefined;
  if (!line) {
    if (!old) return `No such lesson here. Pass the old line in replaces.`;
    if (old.kept && noteLines(notesOf).includes(old.kept)) return people.length
      ? `${owner} keeps that line for all your chats. Save what to do here instead, with that line in replaces.`
      : `That line also stands in your notes for all your chats. If ${owner} asked for it to stop there too, take it out of your notes, then call this again.`;
    putLessons(roomId, lessons.filter((each) => each !== old));
    turn.changed();
    return "Dropped for this group.";
  }
  if (!people.length) return `Only a teammate's correction is kept here. What ${owner} corrects goes where it always does.`;
  const person = people.length === 1 ? people[0] : people.find((each) => each.name === input.who);
  if (!person) return `Several people wrote. Call it again with who: ${people.map((each) => JSON.stringify(each.name)).join(" or ")}.`;
  const same = lessons.find((each) => each.botId === botId && words(each.line) === words(line));
  if (!same || (old && old !== same) || signs(same.line) !== signs(line)) {
    const notes = noteLines(notesOf);
    const was = old ?? same;
    const over = was ? [was.kept, was.over].find((each) => each && notes.includes(each)) : replaces ? notes.find((each) => {
      const note = lessonNote(each);
      return note && named(replaces, note.text, ` from ${note.from} noted ${note.day}`);
    }) : undefined;
    const lesson: GroupLesson = { id: randomUUID(), botId, person: { id: person.id, name: cleanName(person.name) }, line, at: now, said: oneLine(person.said, 500), over };
    putLessons(roomId, [...lessons.filter((each) => each !== old && each !== same), lesson]);
    turn.changed();
  }
  return `Kept for this group from now on. ${owner} decides about your other chats.`;
}

const noteLines = (botId: string) => memoryFileRaw(botId).split(/\r?\n/);

const hooks = { saved: (_botId: string) => {} };
/** `saved` runs after a lesson went into a bot's notes or out of them. */
export const configureGroupLessons = (deps: typeof hooks) => void Object.assign(hooks, deps);

const replacedFile = (botId: string) => join(workspaceDir(botId), "memory-history", "lessons.json");

/** For each kept line of a bot, the line of its notes it took the place of. */
const replacedLines = (botId: string): Record<string, string> =>
  readJsonFile(replacedFile(botId), z.record(z.string(), z.string()), {});

/** Saves MEMORY.md with only `line` changed, and what an Undo of it brings back. */
function saveNotes(botId: string, raw: string, next: string, line: string, over?: string) {
  const { [line]: was, ...rest } = replacedLines(botId);
  const record = () => {
    mkdirSync(dirname(replacedFile(botId)), { recursive: true, mode: 0o700 });
    writeFileAtomic(replacedFile(botId), JSON.stringify(over === undefined ? rest : { ...rest, [line]: over }), { mode: 0o600 });
  };
  // a record without its line in the notes does nothing, a line without its record loses what it replaced
  if (over !== undefined) record();
  if (saveMemoryFile(botId, next, rawRevision(raw)).conflict) throw new Error("the bot's notes changed at the same moment");
  if (over === undefined && was !== undefined) record();
  hooks.saved(botId);
}

const bare = (line: string) => line.replace(/\r$/, "");
const swapped = (lines: string[], at: number, line: string) => lines.with(at, line + (lines[at]!.endsWith("\r") ? "\r" : "")).join("\n");
const without = (raw: string, at: number) => {
  const left = raw.split("\n").toSpliced(at, 1).join("\n");
  return raw.endsWith("\n") ? left : bare(left);
};

/** The notes with the lesson in them once, in the place of the line it replaces while every chat loads that place, else at the end, which always loads. */
function withLesson(raw: string, lesson: GroupLesson): { line: string; next: string; over?: string } {
  const lines = raw.split("\n");
  const there = lines.find((each) => lessonNote(each)?.text === lesson.line);
  if (there !== undefined) return { line: bare(there), next: raw };
  const line = lessonNoteLine(lesson.line, lesson.person.name, lessonDay(lesson.at));
  const cr = lines[0]!.endsWith("\r") ? "\r" : "";
  const at = lesson.over === undefined ? -1 : lines.findIndex((each) => bare(each) === lesson.over);
  let next = at < 0 ? raw : swapped(lines, at, line);
  const { text, newest = "" } = loadedMemory(next);
  if (!`${text}\n${newest}`.split(/\r?\n/).includes(line)) {
    const rest = at < 0 ? raw : without(raw, at);
    next = !rest || rest.endsWith("\n") ? `${rest}${line}${cr}\n` : `${rest}${cr}\n${line}`;
  }
  return { line, next, over: at < 0 ? undefined : lesson.over };
}

/** Takes a kept lesson out of the bot's notes and brings back the line it replaced; false when it is not there. */
export function undoLesson(botId: string, line: string): boolean {
  const raw = memoryFileRaw(botId);
  const lines = raw.split("\n");
  const at = lessonNote(line) ? lines.findIndex((each) => bare(each) === line) : -1;
  if (at < 0) return false;
  const old = replacedLines(botId)[line];
  const back = old !== undefined && !lines.some((each) => bare(each) === old);
  saveNotes(botId, raw, back ? swapped(lines, at, old) : without(raw, at), line);
  return true;
}

/** Takes back a yes whose answer could not be saved: the notes as they were, or only `line` out of them when someone changed them since. */
function putNotesBack(botId: string, before: string, after: string, line: string) {
  try {
    if (saveMemoryFile(botId, before, rawRevision(after)).conflict) undoLesson(botId, line);
    else hooks.saved(botId);
  } catch (error) {
    console.warn("a bot's notes could not be put back", error);
  }
}

/** The owner's answer to a lesson: false when another screen gave it first, undefined when no such lesson is kept here. */
export function answerLesson(roomId: string, id: string, answer: LessonAnswer, notesOf: (botId: string) => string | undefined): boolean | undefined {
  const lesson = savedLessons(roomId).find((each) => each.id === id);
  if (!lesson) return undefined;
  const notes = notesOf(lesson.botId);
  if (lesson.answer || !notes) return false;
  const save = (change: Pick<GroupLesson, "answer" | "kept" | "notesOf">) =>
    putLessons(roomId, savedLessons(roomId).map((each) => (each.id === id ? { ...each, ...change } : each)));
  if (answer === "here") {
    // a yes cut off before its answer was saved may have left its line, which stays when another lesson's yes keeps it
    const { kept } = lesson;
    if (kept && !allLessons().some((each) => each.answer === "everywhere" && each.kept === kept && each.notesOf === notes)) undoLesson(notes, kept);
    save({ answer, kept: undefined, notesOf: undefined });
    return true;
  }
  const before = memoryFileRaw(notes);
  const { line, next, over } = withLesson(before, lesson);
  if (next !== before) {
    save({ kept: line, notesOf: notes });
    saveNotes(notes, before, next, line, over);
  }
  try {
    save({ answer, kept: line, notesOf: notes });
  } catch (error) {
    // the question stays open, so the next answer alone decides about the notes
    if (next !== before) putNotesBack(notes, before, next, line);
    throw error;
  }
  return true;
}

/** The save_lesson tool. Only a bot turn's own token may call it, on a turn `turn` opens to it. */
export async function groupLessonRoute(req: IncomingMessage, res: ServerResponse, deps: {
  caller(header: string | string[] | undefined): { botId: string; threadId: string } | undefined;
  turn(source: { botId: string; threadId: string }): LessonTurn | undefined;
}): Promise<void> {
  const source = deps.caller(req.headers.authorization);
  if (!source) return json(res, 403, { error: "unknown sender" });
  const body = await readBody(req);
  const turn = deps.turn(source);
  if (!turn) return json(res, 403, { error: "save_lesson is not open to this turn" });
  return json(res, 200, { text: saveLesson(turn, body ?? {}) });
}
