// Plan-step tries: a step of a group's plan that a bot marks done is one row, its own words against what the turn showed since the last step ended.
// A run, a PR, a picture or a file is proof; the bot's own words, or one proof for several steps at once, are NO-READING.
import { createHash } from "node:crypto";
import { basename } from "node:path";

import type { RuntimeEvent } from "./contracts.ts";
import type { EndedStep } from "./group-steps.ts";
import { redactPreview } from "./tool-detail.ts";
import { lastStepTry, saveTry } from "./tries.ts";
import type { TryResult } from "./tries-read.ts";

const GOT_MAX = 200;
const FILES = 32;

interface Shown { run?: { command: string; exitCode: number }; pr?: string; picture?: string; files: string[]; said?: string }
interface Proof { got: string | null; result: TryResult; evidence?: string; files?: string[] }
interface StepTriesDeps {
  context(botId: string, chat: string): { project: string; model: string } | undefined;
  /** the thread a bot's turn in this chat runs under */
  slot(chat: string, botId: string): string;
  log?(line: string): void;
}

const short = (text: string) => redactPreview(text).slice(0, GOT_MAX).trim();

/** The first line a bot wrote itself; a quoted line is somebody else's. */
const firstLine = (text: string) => text.split("\n").find((line) => line.trim() && !/^\s*>/.test(line))?.replace(/^\s*(?:#+|[-*])\s+/, "") ?? "";

function proofOf({ run, pr, picture, files, said }: Shown): Proof {
  if (run) return { got: `${run.command} -> exit ${run.exitCode}`, result: run.exitCode === 0 ? "HIT" : "MISS" };
  if (pr) return { got: `PR #${pr.split("/").at(-1)}`, result: "HIT", evidence: pr };
  if (picture) return { got: short(picture), result: "HIT" };
  if (files.length) return { got: short(files.map((path) => basename(path)).join(", ")), result: "HIT", files };
  return { got: said || null, result: "NO-READING" };
}

export function createStepTries(deps: StepTriesDeps) {
  const turns = new Map<string, Shown>();
  let chain = Promise.resolve();
  const shown = (threadId: string) => {
    const known = turns.get(threadId) ?? { files: [] };
    turns.set(threadId, known);
    return known;
  };

  const save = async (bot: string, chat: string, steps: EndedStep[], at: number, proof: Proof) => {
    const about = deps.context(bot, chat);
    if (!about) return;
    const ended = [];
    for (const { step, open } of steps) {
      const episode = createHash("sha256").update(step).digest("hex").slice(0, 32), last = await lastStepTry(bot, chat, episode);
      if (open || !last) ended.push({ step, episode, last });
    }
    const result = ended.length > 1 ? "NO-READING" : proof.result;
    for (const { step, episode, last } of ended) {
      await saveTry({
        ts: new Date(at).toISOString(), bot, chat, runId: `step@${at}`, episode, try: (last?.tries ?? 0) + 1,
        expected: step, got: proof.got, fixed: result === "HIT" && Boolean(last?.missed), status: "completed", files: proof.files ?? [],
        project: about.project, kind: "step", check: step, result, model: about.model, evidence: proof.evidence ?? proof.got ?? "",
      }, deps.log);
    }
  };

  return {
    event(event: RuntimeEvent): void {
      if (event.type === "turn.started" || event.type === "turn.completed") turns.delete(event.threadId);
      if (event.type !== "item.completed") return;
      if (event.itemType === "assistant_text") {
        const said = event.summarized || event.phase === "commentary" ? "" : short(firstLine(event.text));
        if (said) shown(event.threadId).said = said;
        return;
      }
      if (event.shell) shown(event.threadId).run = event.shell;
      if (event.pr) shown(event.threadId).pr = event.pr;
      if (event.ok && event.writes?.length) shown(event.threadId).files.push(...event.writes);
    },
    /** A picture the bot put in the chat, by its file name. */
    picture(botId: string, chat: string, name: string): void {
      shown(deps.slot(chat, botId)).picture = name;
    },
    /** Called as a plan is saved, with the steps that save ended and the files it names. */
    done(botId: string, chat: string, steps: EndedStep[], at: number, files: string[]): void {
      if (!steps.length) return;
      const slot = deps.slot(chat, botId), seen = turns.get(slot) ?? { files: [] };
      turns.delete(slot);
      const proof = proofOf({ ...seen, files: [...new Set([...seen.files, ...files])].slice(0, FILES) });
      chain = chain.then(() => save(botId, chat, steps, at, proof)).catch((error) => deps.log?.(`Tries: could not save a plan step: ${error instanceof Error ? error.message : String(error)}`));
    },
    settled: () => chain,
  };
}
