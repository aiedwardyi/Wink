import type { Message } from "../store.ts";

export const SIZE = 3_000;
export const pane = (helper: number) => helper.toString(16).padStart(8, "0");
export const sessionOf = (helper: number) => `${pane(helper)}-0000-4000-a000-000000000000`;

/** A line of a chat whose helpers take turns: one of ten lines is a helper's launch or note. */
export function row(i: number, helpers: number): Message {
  const base = { id: `r${i}`, parentId: i ? `r${i - 1}` : null, at: i + 1 };
  const helper = Math.floor(i / 10) % helpers;
  if (i % 10 === 0) return { ...base, role: "user", kind: "text", text: "Check this" };
  if (i % 10 === 5) return i < helpers * 10
    ? { ...base, role: "bot", kind: "launch", text: `Launched Job${helper}\nSession: ${sessionOf(helper)}` }
    : { ...base, role: "bot", kind: "note", text: `[pane ${pane(helper)}] [Job${helper}] Step ${i}`, workerSessionId: sessionOf(helper) };
  return { ...base, role: "bot", kind: "activity", tool: { name: "Read", ok: true } };
}
export const chat = (helpers: number) => Array.from({ length: SIZE }, (_, i) => row(i, helpers));
