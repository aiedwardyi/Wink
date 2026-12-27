// @vitest-environment happy-dom
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";

import { keepRoutinesOnce } from "../../server/routine-once";
import { RoutineRequestService, type RoutineProposalInput, type RoutineRequestOptionCard } from "../../server/routine-requests";
import { RoutineManager, type RoutineManagerOptions } from "../../server/routines";
import type { Store } from "../../server/store";
import { ApprovalCard } from "@/components/ApprovalCard";
import { conversationPreview, roomConversationPreview } from "@/lib/conversation-preview";
import { applyLocale, t, type LocaleId } from "@/lib/i18n";
import { StoreProvider, type Bot, type Group, type Message } from "@/state/store";

const dirs: string[] = [];
afterEach(() => {
  applyLocale("en");
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const here = { botId: "bot-1", threadId: "thread-1" };
const SCHEDULE = { type: "weekly" as const, time: "09:00", weekdays: ["monday" as const, "friday" as const] };
const INSTRUCTIONS = "Action: Create routine\nNext run: whenever";
const ACTIONS = ["create", "update", "rename", "pause", "resume", "run_now", "delete"] as const;
type Action = (typeof ACTIONS)[number];
const OUTCOMES = ["made at once", "confirmed", "refused", "undone", "confirmed around a restart"] as const;
type Outcome = (typeof OUTCOMES)[number];

/** The card of one action after one outcome, as the server leaves it. */
async function settled(action: Action, outcome: Outcome): Promise<RoutineRequestOptionCard> {
  const dir = mkdtempSync(join(tmpdir(), "wink-routine-card-"));
  dirs.push(dir);
  const options: RoutineManagerOptions = {
    file: join(dir, "routines.json"), now: () => Date.parse("2026-08-28T10:00:00Z"), botState: () => "busy",
    createTask: () => null, startTurn: async () => {}, startChatTurn: async () => {},
    onRemoved: (routine) => once.removed(routine),
  };
  const rows: { id: string; card: RoutineRequestOptionCard }[] = [];
  let lost = false;
  const store = {
    messagesFor: () => rows, optionRows: () => rows, row: (_: string, id: string) => rows.find((row) => row.id === id), onChange: () => {}, importingSync: false,
    appendMessage: (_: string, { card }: { card: RoutineRequestOptionCard }) => rows[rows.push({ id: `card-${rows.length}`, card }) - 1]!,
    patchMessage: (_: string, id: string, { card }: { card: RoutineRequestOptionCard }) => {
      if (lost) throw new Error("Wink closed");
      return Object.assign(rows.find((row) => row.id === id)!, { card });
    },
  };
  const manager = () => new RoutineManager(options);
  let routines = manager();
  // SAFETY: removed() only reads a row and writes its card.
  const once = keepRoutinesOnce(store as unknown as Store, routines);
  const service = () => new RoutineRequestService({ store, routines, now: options.now, timeZone: () => "Asia/Seoul" });
  const answer = (requestId: string, behavior: "allow" | "deny") => service().resolve({ ...here, requestId, behavior });

  let routineId = "";
  if (action !== "create") {
    await service().propose({ ...here, atOnce: true, proposal: { action: "create", routine: { name: "Brief", instructions: INSTRUCTIONS, schedule: { type: "weekly", time: "08:00", weekdays: ["monday"] } } } });
    routineId = routines.listRoutines()[0]!.id;
    if (action === "resume") routines.update(routineId, { enabled: false });
  }
  const proposal: RoutineProposalInput = action === "create" ? { action, routine: { name: "Brief", instructions: INSTRUCTIONS, schedule: SCHEDULE } }
    : action === "update" ? { action, routineId, changes: { schedule: SCHEDULE } }
      : action === "rename" ? { action: "update", routineId, changes: { name: "Look" } }
        : { action, routineId };
  const { requestId } = await service().propose({ ...here, proposal, atOnce: outcome === "made at once" || outcome === "undone" });
  if (outcome === "confirmed") answer(requestId, "allow");
  if (outcome === "refused") answer(requestId, "deny");
  if (outcome === "undone") routines.remove(routines.listRoutines()[0]!.id);
  if (outcome === "confirmed around a restart") {
    lost = true;
    try { answer(requestId, "allow"); } catch { /* it closed before the card was written */ }
    lost = false;
    routines = manager();
    answer(requestId, "allow");
  }
  return rows.at(-1)!.card;
}

/** Everything a person reads about that card, in one language. */
function read(card: RoutineRequestOptionCard, locale: LocaleId) {
  applyLocale(locale);
  const message = { id: "card", role: "bot", kind: "options", at: 1, card } as Message;
  const box = document.createElement("div");
  box.innerHTML = renderToStaticMarkup(createElement(StoreProvider, null, createElement(ApprovalCard, { bot: { name: "Atlas" } as Bot, message })));
  const [top, detail, foot] = [box.firstElementChild!.children[0]!, box.querySelector("pre")!, box.firstElementChild!.lastElementChild!];
  const chat = { messages: [message], activeLeafId: "card", busy: false, activity: undefined };
  return {
    header: top.textContent!.trim(), foot: foot.textContent!.trim(), detail: detail.textContent!,
    // SAFETY: a preview reads only the messages and who works.
    list: conversationPreview(chat as unknown as Bot, t), room: roomConversationPreview({ ...chat, memberIds: ["bot-1"] } as unknown as Group, [{ id: "bot-1", name: "Atlas" } as Bot], false, t),
  };
}

const SAYS: Record<Action, [en: string, ko: string]> = {
  create: ["Alarm scheduled", "알람이 예약됨"],
  update: ["Alarm updated", "알람이 업데이트됨"],
  rename: ["Alarm updated", "알람이 업데이트됨"],
  pause: ["Alarm paused", "알람이 일시 중지됨"],
  resume: ["Alarm resumed", "알람이 재개됨"],
  run_now: ["Alarm run queued", "알람 실행이 대기열에 추가됨"],
  delete: ["Alarm deleted", "알람이 삭제됨"],
};
// A delete never happens at once, and leaves nothing to undo.
const WALK = ACTIONS.flatMap((action) => OUTCOMES.filter((outcome) => action !== "delete" || (outcome !== "made at once" && outcome !== "undone"))
  .flatMap((outcome) => (["en", "ko"] as const).map((locale) => [action, outcome, locale] as const)));

describe("a settled alarm card says what became of it", () => {
  it.each(WALK)("%s, %s, %s", async (action, outcome, locale) => {
    const said = read(await settled(action, outcome), locale);
    const words = outcome === "refused" ? ["Cancelled", "취소됨"] : outcome === "undone" && action === "create" ? SAYS.delete : SAYS[action];
    const word = words[locale === "en" ? 0 : 1];
    const nextRun = outcome !== "refused" && outcome !== "undone" && action !== "pause" && action !== "delete";
    expect(said).toMatchObject({ header: word, foot: word, list: word });
    expect(said.room).toContain(word);
    const [head, instructions] = said.detail.split(/\n\n.*:\n/);
    expect(instructions).toBe(INSTRUCTIONS);
    expect(/^(?:Next run|다음 실행): .*\d/m.test(head!)).toBe(nextRun);
    expect(/^(?:Next run|다음 실행): /m.test(head!)).toBe(nextRun);
    if (locale === "ko") expect(head!.replaceAll("Brief", "").replaceAll("Look", "").replaceAll("Asia/Seoul", "").replaceAll("이 PC의 Wink", "").replace(/[AP]M/g, "")).not.toMatch(/[A-Za-z]/);
  });
});

describe("an alarm card that waits", () => {
  it.each(ACTIONS)("still asks to %s, in the words it had", async (action) => {
    const card = { ...await settled(action, "refused"), answered: undefined };
    const said = read(card, "en");
    expect(said.header).toMatch(/^Atlas wants to (?:schedule|change) an alarm(?:schedule|manage)_routine$/);
    expect(said.list).toBe(card.title);
    expect(said.detail).toBe(card.subtitle.replace("routine", "alarm"));
  });
});
