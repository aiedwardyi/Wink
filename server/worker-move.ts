import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, lstat, mkdir, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { AccountContext } from "./account-policy.ts";
import type { ModelCatalog } from "./contracts.ts";
import { exhaustedWindow } from "./drivers/rate-limits.ts";
import { alias, modelWindows, nextEngines, sameLogin, successors, type Login, type Rotation } from "./limit-rotation.ts";
import type { LimitWait } from "./limit-wait-store.ts";
import { hasCapacity } from "./limit-wait.ts";
import type { createWorkerLaunch } from "./worker-launch.ts";
import type { WorkerMove } from "./worker-panes.ts";

type Launch = ReturnType<typeof createWorkerLaunch>;
type Input = Parameters<Launch>[0];

// A limit this soon after a move is the same search, so a sign-in it left stays out.
const SEARCH_MS = 10 * 60_000;

const size = (path: string) => lstat(path).then((stat) => stat.isFile() ? stat.size : undefined, () => undefined);

async function claudeFile(home: string, id: string) {
  for (const folder of await readdir(join(home, "projects")).catch(() => [])) {
    const path = join("projects", folder, `${id}.jsonl`);
    if (await size(join(home, path)) !== undefined) return path;
  }
}

/** Puts a saved conversation where the program looks for it under another sign-in; the id it has there. */
async function carry(worker: WorkerMove, home: string, target: string) {
  for (const id of [worker.nativeId, worker.forkOf]) {
    if (!id) continue;
    const path = worker.engine === "claude" ? await claudeFile(home, id)
      : new RegExp(`sessions(?:[\\\\/]\\d+){3}[\\\\/]rollout-[^\\\\/]+-${id}\\.jsonl$`, "i").exec(worker.transcriptPath ?? "")?.[0];
    if (!path || await size(join(home, path)) === undefined) continue;
    const [from, to] = [join(home, path), join(target, path)];
    await mkdir(dirname(to), { recursive: true });
    // One file under both homes: a copy would miss what the program writes until it has ended.
    try { await link(from, to); return id; } catch {}
    if (await size(to) === undefined) await copyFile(from, to, constants.COPYFILE_EXCL);
    return await size(to) === await size(from) ? id : undefined;
  }
}

/** Finds the next sign-in of the same AI for a helper at its usage limit, in the order and with the checks the chats use. */
export function createWorkerMove(launch: Launch, { rotation, usage, account, models, now = Date.now }: {
  rotation: Pick<Rotation, "snapshot" | "login" | "allowed" | "stored" | "verify" | "main" | "label">;
  usage(row: Pick<LimitWait, "selection">, binding: { identity: string; valid(): boolean }): Promise<Parameters<typeof hasCapacity>[0]>;
  account(id: string, generation: number): AccountContext | undefined | Promise<AccountContext | undefined>;
  models(id: string): ModelCatalog | undefined;
  now?: () => number;
}) {
  const ready = (slot: Login) => rotation.allowed(slot) && sameLogin(slot, rotation.login(slot.id));
  const verified = async (slot: Login) => ready(slot) && await rotation.verify(slot) && ready(slot);
  const room = async (slot: Login, model: string) => {
    try {
      if (!await verified(slot)) return false;
      const result = await usage({ selection: { instanceId: slot.id, model } }, { identity: slot.identity, valid: () => ready(slot) });
      return hasCapacity({ ...result, stored: rotation.stored?.(slot.id) ?? result.stored }, model, now()) && await verified(slot);
    } catch { return false; }
  };

  async function move(input: Input, worker: WorkerMove) {
    const slots = rotation.snapshot();
    const source = slots.find((slot) => slot.id === worker.accountId && slot.generation === worker.accountGeneration && slot.engine === (worker.engine === "agy" ? "gemini" : worker.engine));
    const home = source && ready(source) ? (await account(source.id, source.generation))?.home : undefined;
    if (!source || !home) throw new Error("Worker account is unavailable or signed out");
    const start = async (slot: Login, left: WorkerMove["left"]) => {
      const target = await account(slot.id, slot.generation);
      if (!target) return;
      const kept = worker.fresh || worker.engine === "agy" ? undefined : await carry(worker, home, target.home);
      const conversation = !kept ? { nativeId: "", fresh: true as const } : worker.engine === "claude" ? { nativeId: randomUUID(), forkOf: kept } : { nativeId: kept };
      const started = await launch({ ...input, resume: { engine: worker.engine, template: worker.template, movable: true, auto: worker.auto, left,
        accountId: slot.id, accountGeneration: slot.generation, moved: rotation.label(slot), ...conversation } });
      if (started?.kind === "managed" && started.session?.model === worker.model) return { ...started, moved: rotation.label(slot) };
    };
    if (worker.fresh) return start(source, worker.left);

    const left = [...(worker.left && now() - worker.left.at < SEARCH_MS ? worker.left.ids : []), source.id];
    const attempted = new Set(slots.filter((slot) => left.includes(slot.id)).map(alias));
    const lists = (id: string) => {
      const list = models(id);
      return list?.default === worker.model || list?.options.some((option) => option.id === worker.model);
    };
    const main = slots.find((slot) => slot.id === rotation.main(source.base));
    for (const slot of [...(main ? [main] : []), ...successors(slots, main ?? source, attempted)]) {
      if (attempted.has(alias(slot)) || (lists(source.id) && !lists(slot.id))) continue;
      attempted.add(alias(slot));
      const model = worker.model ?? (slot.engine === "gemini" ? models(slot.id)?.default : undefined);
      const started = await room(slot, model ?? "") && await start(slot, { at: now(), ids: left }).catch(() => undefined);
      if (started) return started;
    }

    for (const slot of slots) slot.mainId = rotation.main(slot.base);
    for (const slot of nextEngines({ slots, attempted, visited: new Set([source.base]) }, source)) {
      const open = slot.engine === "claude" || slot.engine === "codex" ? await room(slot, models(slot.id)?.default ?? "")
        : await verified(slot) && !exhaustedWindow(modelWindows(rotation.stored?.(slot.id), models(slot.id)?.default ?? ""), now());
      if (open) return { kind: "none" as const, next: rotation.label(slot) };
    }
    return { kind: "none" as const };
  }

  /** The next sign-in of that AI with room, for a launch whose Main has none. */
  const spare = async (main: AccountContext, model?: string) => {
    const slots = rotation.snapshot();
    const from = slots.find((slot) => slot.id === main.id && slot.generation === main.generation);
    if (!from) return;
    for (const slot of successors(slots, from, new Set([alias(from)]))) {
      if (await room(slot, model ?? models(slot.id)?.default ?? "")) return account(slot.id, slot.generation);
    }
  };

  let last: Promise<unknown> = Promise.resolve();
  return async ({ move: worker, ...input }: Input & { move?: WorkerMove }) => {
    if (worker) {
      // One after another, so a later helper's fresh check sees the sign-in the earlier one took.
      const moved = last.catch(() => {}).then(() => move(input, worker));
      last = moved;
      return moved;
    }
    const { resume } = input;
    const copied = resume?.forkOf && await account(resume.accountId, resume.accountGeneration);
    // Once Claude has written the copy it opens by itself; until then it is made again.
    return launch(copied && await claudeFile(copied.home, resume.nativeId) ? { ...input, resume: { ...resume, forkOf: undefined } } : input, spare);
  };
}
