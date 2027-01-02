import { EASE_STANDARD, MOTION_LARGE_MS } from "@/lib/motion";
import {
  PLAN_DIGIT_DELAY_MS, PLAN_DIGIT_MS, PLAN_EASE, PLAN_IN_DELAY_MS, PLAN_IN_MS, PLAN_LAND_DELAY_MS, PLAN_LAND_MS, PLAN_LEAVE_MS, PLAN_OUT_MS, PLAN_SLIDE_MS,
} from "@/lib/motion-character";
import { reducedMotion } from "@/lib/phone-swipe";

interface Row { li: HTMLElement; kind?: string; dot: HTMLElement; line: HTMLElement | null; body: HTMLElement; y: number; dotY: number; bodyY: number; lineY: number; lineEnd: number }

/** The list as it looks now, in the middle of a move too. */
export interface PlanShot { rows?: Map<string, Row>; swaps: Map<string, HTMLElement>; focus?: string }

const rowsOf = (list: HTMLElement) => [...list.querySelectorAll<HTMLElement>("li[data-plan-row]")];

function readRows(list: HTMLElement) {
  const rows = new Map<string, Row>();
  for (const li of rowsOf(list)) {
    const dot = li.querySelector<HTMLElement>(".plan-dot")!, line = li.querySelector<HTMLElement>(".plan-line"), body = li.querySelector<HTMLElement>(":scope > :last-child")!;
    const run = line?.getBoundingClientRect();
    rows.set(li.dataset.planRow!, {
      li, kind: li.dataset.kind, dot, line, body, y: li.getBoundingClientRect().top, dotY: dot.getBoundingClientRect().top, bodyY: body.getBoundingClientRect().top,
      lineY: run?.top ?? 0, lineEnd: run?.bottom ?? 0,
    });
  }
  return rows;
}

export function planShot(list: HTMLElement, rows: boolean): PlanShot {
  return {
    rows: rows ? readRows(list) : undefined,
    swaps: new Map([...list.querySelectorAll<HTMLElement>("[data-swap]")].map(el => [el.dataset.swap!, el])),
    focus: list.contains(document.activeElement) ? document.activeElement!.closest<HTMLElement>("li[data-plan-row]")?.dataset.planRow : undefined,
  };
}

/** Settles once the checks of these steps are drawn; at once where nothing is drawn. */
export function checksDrawn(list: HTMLElement, steps: readonly string[]) {
  return Promise.allSettled(rowsOf(list).filter(li => steps.includes(li.dataset.planRow!))
    .flatMap(li => li.getAnimations?.({ subtree: true }) ?? []).filter(run => "transitionProperty" in run).map(run => run.finished));
}

const moves = new WeakMap<HTMLElement, Animation[]>();

/** Moves the list from `before` to where React just put it. `fold`: the pile opened or closed. */
export function movePlan(list: HTMLElement, before: PlanShot, fold: boolean) {
  const rows = rowsOf(list);
  if (before.focus !== undefined && !list.contains(document.activeElement)) {
    (rows.find(li => li.dataset.planRow === before.focus) ?? rows[0])?.querySelector("button")?.focus({ preventScroll: true });
  }
  if (!list.animate || reducedMotion()) return;
  const left = !fold && [...before.rows?.keys() ?? []].some(key => rows.every(li => li.dataset.planRow !== key));
  for (const now of list.querySelectorAll<HTMLElement>("[data-swap]")) {
    const was = before.swaps.get(now.dataset.swap!);
    if (was && was !== now) swap(was, now, left);
  }
  if (!before.rows) return;
  // A newer update moves on from where the last one is on screen.
  for (const move of moves.get(list) ?? []) move.cancel();
  const running: Animation[] = [];
  moves.set(list, running);
  const was = before.rows, order = [...was.keys()];
  const now = readRows(list), keys = [...now.keys()];
  const ghosts = list.querySelector<HTMLElement>(".plan-ghosts")!, base = ghosts.getBoundingClientRect().top;
  const slide = fold ? { duration: MOTION_LARGE_MS, easing: EASE_STANDARD } : { duration: PLAN_SLIDE_MS, easing: PLAN_EASE };
  const move = (el: HTMLElement, from: string) => running.push(el.animate({ transform: [from, "none"] }, slide));
  const enter = (el: HTMLElement) => el.animate({ opacity: [0, 1] }, { duration: PLAN_IN_MS, delay: PLAN_IN_DELAY_MS, fill: "backwards" });
  /** What React took out stays on top until it has faded. */
  const ghost = (el: HTMLElement, y: number, to: number, fade: KeyframeAnimationOptions) => {
    el.style.top = `${y - base}px`;
    ghosts.append(el);
    el.animate({ opacity: [1, 0] }, { ...fade, fill: "both" });
    const go = el.animate({ transform: ["none", `translateY(${to}px)`] }, { ...slide, fill: "forwards" });
    go.onfinish = go.oncancel = () => el.remove();
  };

  const pile = now.get("");
  const first = was.get(order[0]!);
  if (pile && !was.has("") && first && !now.has(order[0]!)) {
    was.set("", { ...first, kind: pile.kind, body: pile.body });
    // Its circle turns into the pile's, so it fades in front of it.
    first.dot.style.zIndex = "1";
    enter(pile.body);
  }
  keys.forEach((key, i) => {
    const row = now.get(key)!, old = was.get(key);
    if (!old) {
      if (fold) row.li.animate({ opacity: [0, 1], transform: ["translateY(-14px)", "none"] }, slide);
      else enter(row.li);
      return;
    }
    const by = old.y - row.y;
    if (Math.abs(by) > .5) move(row.li, `translateY(${by}px)`);
    const dot = old.dotY - row.dotY - by;
    if (Math.abs(dot) > .5) move(row.dot, `translateY(${dot}px)`);
    if (row.line) {
      // The line reaches as far as it did: over the steps that just left, down to the one it leads to now.
      const above = was.get(order[order.indexOf(keys[i + 1]!) - 1]!);
      const start = old.line ? old.lineY : row.lineY + by;
      const end = Math.max(start, (above ?? old).line ? (above ?? old).lineEnd : start);
      const size = (end - start) / (row.lineEnd - row.lineY);
      if (Math.abs(size - 1) > .01 || Math.abs(start - row.lineY - by) > .5) move(row.line, `translateY(${start - row.lineY - by}px) scaleY(${size})`);
    }
    if (old.kind !== row.kind) {
      ghost(old.body, old.bodyY, row.y - old.y, { duration: PLAN_OUT_MS });
      enter(row.body);
    }
  });
  let under = true;
  for (const key of order) {
    const row = was.get(key)!;
    if (now.has(key)) {
      under &&= !key;
    } else if (fold) {
      ghost(row.li, row.y, -14, { duration: PLAN_LEAVE_MS });
    } else {
      ghost(row.body, row.bodyY, -34, { duration: PLAN_LEAVE_MS });
      // Its circle slides into the pile, unless a step that stays is in the way.
      if (pile && under && row.li.dataset.state === "done") ghost(row.dot, row.dotY, pile.dotY - row.dotY, { duration: PLAN_LAND_MS, delay: PLAN_LAND_DELAY_MS });
      else ghost(row.dot, row.dotY, -34, { duration: PLAN_LEAVE_MS });
    }
  }
}

function swap(was: HTMLElement, now: HTMLElement, late: boolean) {
  const time = late ? { duration: PLAN_DIGIT_MS, delay: PLAN_DIGIT_DELAY_MS } : { duration: MOTION_LARGE_MS, easing: EASE_STANDARD };
  const by = now.dataset.roll === undefined ? 0 : 100;
  now.nextElementSibling!.replaceChildren(was);
  now.animate({ transform: [`translateY(${by}%)`, "none"], opacity: [0, 1] }, { ...time, fill: "backwards" });
  const out = was.animate({ transform: ["none", `translateY(-${by}%)`], opacity: [1, 0] }, { ...time, fill: "both" });
  out.onfinish = out.oncancel = () => was.remove();
}
