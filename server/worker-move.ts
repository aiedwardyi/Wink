import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, lstat, mkdir, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { AccountContext } from "./account-policy.ts";
import type { ModelCatalog } from "./contracts.ts";
import { exhaustedWindow } from "./drivers/rate-limits.ts";
import { alias, astraBackups, isAstra, modelWindows, nextEngines, sameLogin, successors, waitChoice, type Login, type Rotation } from "./limit-rotation.ts";
import { listsModel, offeredDefault } from "./plan-models.ts";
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
  rotation: Pick<Rotation, "snapshot" | "signedOut" | "login" | "allowed" | "stored" | "verify" | "main" | "label" | "pastDue" | "offers" | "hasModelList" | "runsPrevious" | "planCatalog">;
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
      return hasCapacity({ ...result, stored: rotation.stored?.(slot.id) ?? result.stored }, model, now(), rotation.planCatalog?.(slot.id)) && await verified(slot);
    } catch { return false; }
  };

  const backups = (from: Login, slots: Login[], model?: string | null) => {
    if (from.engine === "codex" && isAstra(model)) return astraBackups(slots, model, rotation);
    const lists = (catalog?: ModelCatalog) => !!catalog && !!model && listsModel(catalog, model);
    return lists(models(from.id)) ? slots.filter(slot => lists(models(slot.id))) : slots;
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
    const main = slots.find((slot) => slot.id === rotation.main(source.base));
    const candidates = [...(main ? [main] : []), ...successors(slots, main ?? source, attempted)];
    for (const slot of backups(source, candidates, worker.model)) {
      if (attempted.has(alias(slot))) continue;
      attempted.add(alias(slot));
      const model = worker.model ? waitChoice(rotation, slot.id, { instanceId: slot.id, model: worker.model }).selection.model : models(slot.id)?.default;
      const started = await room(slot, model ?? "") && await start(slot, { at: now(), ids: left }).catch(() => undefined);
      if (started) return started;
    }

    for (const slot of slots) slot.mainId = rotation.main(slot.base);
    for (const slot of nextEngines({ slots, attempted, visited: new Set([source.base]) }, source)) {
      const list = models(slot.id);
      const model = list && offeredDefault(slot.id, list, rotation.offers);
      if (!model && rotation.offers) continue;
      const open = slot.engine === "claude" || slot.engine === "codex" ? await room(slot, model ?? "")
        : await verified(slot) && !exhaustedWindow(modelWindows(rotation.stored?.(slot.id), model ?? ""), now());
      if (open) return { kind: "none" as const, next: rotation.label(slot) };
    }
    return { kind: "none" as const };
  }

  /** The next sign-in of that AI with room, for a launch whose Main is signed out or has none. */
  const spare = async (main: AccountContext, model?: string) => {
    const signedOut = rotation.signedOut?.(main.id);
    const slots = rotation.snapshot(main.id, signedOut);
    const from = signedOut ?? slots.find((slot) => slot.id === main.id && slot.generation === main.generation)
      ?? slots.find((slot) => slot.base === main.of);
    if (!from) return;
    const candidates = from.id === main.id ? successors(slots, from, new Set([alias(from)])) : [from, ...successors(slots, from, new Set([alias(from)]))];
    for (const slot of backups(from, candidates, model)) {
      const target = model ? waitChoice(rotation, slot.id, { instanceId: slot.id, model }).selection.model : models(slot.id)?.default ?? "";
      if (await room(slot, target)) return account(slot.id, slot.generation);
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
    return launch(copied && await claudeFile(copied.home, resume.nativeId) ? { ...input, resume: { ...resume, forkOf: undefined } } : input, spare, rotation.pastDue);
  };
}
