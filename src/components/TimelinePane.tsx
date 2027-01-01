import { createContext, memo, useCallback, useContext, useDeferredValue, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { ChevronRight, History, Paperclip, Pencil, Search } from "lucide-react";
import { flushSync } from "react-dom";
import { z } from "zod";

import { request } from "@/lib/api-request";
import { DEMO_CHIP } from "@/lib/chip-style";
import { choiceLabel } from "@/lib/choice-label";
import { attachmentImageUrl } from "@/lib/composer-attachments";
import { localeTag, useI18n, type LocaleId, type MessageKey } from "@/lib/i18n";
import { keepUnchanged } from "@/lib/keep-unchanged";
import { fresh, Kept, keptPane, stale, type Answer } from "@/lib/kept";
import { adjacentMedia, type MediaReference, type PreviewImage } from "@/lib/media-viewer";
import { watchMemorySave } from "@/lib/memory-clean-events";
import { fileOpen, openFile } from "@/lib/open-file";
import { reducedMotion } from "@/lib/phone-swipe";
import { linkedFileSrc, showName, type KeptTab } from "@/lib/show-pane";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { useWhenBack, useWhenHere } from "@/lib/use-when-back";
import { useConnected } from "@/state/store";
import { entryTime, pickStamp } from "../../shared/timeline-time";
import { wheelZoomFactor } from "./image-zoom";
import { MediaViewer } from "./MediaViewer";
import { actual, LaneHead, PickResult, ScopeToggle, type Scope } from "./TimelineResults";
import { computeWindow, estimatePickHeight, flattenPickSlots, INLINE_MAX, slicePickSections, sumRange, windowCoversViewport, type PickSlot } from "./timeline-window";
import "./TimelinePane.css";

const picture = z.object({ path: z.string(), caption: z.string().optional() });
const entry = z.object({
  id: z.string(),
  at: z.number().optional(),
  binding: z.enum(["verified", "unbound"]).optional(),
  key: z.string(),
  replacedBy: z.string().optional(),
  picked: z.string(),
  picture: picture.optional(),
  over: z.array(z.string()),
  overPictures: z.array(picture),
  said: z.string().optional(),
  files: z.array(z.string()),
  thread: z.string().optional(),
  project: z.string().optional(),
  expect: z.string().trim().min(1).optional().catch(undefined),
  actual: actual.optional().catch(undefined),
  tweaks: z.array(z.object({ at: z.string(), said: z.string() })),
});
const topic = z.object({ entries: z.array(entry), more: z.boolean().optional(), lanes: z.boolean().optional() });

type Picture = z.infer<typeof picture>;
type Entry = z.infer<typeof entry>;
type Row = Entry & { older: Entry[]; hay: string };

const stampOf = (id: string) => /^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?/.exec(id)?.[0] ?? id;
const dayOf = (id: string) => id.slice(0, 10);
const timeOf = (id: string) => stampOf(id).slice(11);
const entryStamp = (entry: Entry) => entry.binding === "unbound" ? "" : entry.at === undefined ? stampOf(entry.id) : pickStamp(entry.at);
const when = (stamp: string, now: Date) => (stamp.startsWith(`${now.getFullYear()}-`) ? stamp.slice(5) : stamp);
// A picture shown in chat is copied to attachments, which any chat can load; a bot's own file loads only through a chat that links it.
const pictureSrc = (threadId: string, path: string) => (/[\\/]attachments[\\/][^\\/]+$/.test(path) && attachmentImageUrl(path)) || linkedFileSrc(threadId, path);
const same = (a = "", b = "") => a.trim().toLowerCase() === b.trim().toLowerCase();
const LABEL = /^(?:option\s+)?([a-z]|\d{1,2})\s*[-.):]\s+/i;
// a caption may drop its option's letter, as the server accepts; two letters must agree
const names = (caption: string, label: string) => {
  const [a, b] = [LABEL.exec(caption.trim())?.[1], LABEL.exec(label.trim())?.[1]];
  return (!a || !b || same(a, b)) && same(caption.trim().replace(LABEL, ""), label.trim().replace(LABEL, ""));
};

// A tab switch unmounts the pane, so each replaced pick's fold, the search and the project filter live here for the session.
const folds = new Kept<boolean>();
const queries = new Kept<string>();
const scopes = new Kept<Scope>();
type View = { x: number; y: number; scale: number };
type Day = { day: string; rows: Row[] };
type Lanes = { phone: boolean };

const ViewPicture = createContext<(path: string, threadId: string, opener: HTMLElement) => void>(() => {});
const Redraw = createContext<() => void>(() => {});

const labelOf = (option: string) => choiceLabel(option).text;

// Captions name their option; uncaptioned pictures pair in order with the options left over, only when the counts match.
function crossedOf({ picked, over, overPictures }: Entry): { label: string; picture?: Picture }[] {
  if (!over.length) return overPictures.map((each) => ({ label: each.caption ?? "", picture: each }));
  // a pick can hold one option both with the bot's mark and without
  const labels = [...new Set(over.map(labelOf))].filter((label) => label !== labelOf(picked));
  const named = labels.map((label) => overPictures.find((each) => each.caption && names(each.caption, label)));
  const loose = overPictures.filter((each) => !each.caption);
  const paired = loose.length === named.filter((each) => !each).length;
  let next = 0;
  return labels.map((label, i) => ({ label, picture: named[i] ?? (paired ? loose[next++] : undefined) }));
}

const hayOf = (each: Entry) => [each.key, each.picked, each.said ?? "", ...each.over, ...each.tweaks.map((tweak) => tweak.said), each.expect, each.actual?.text].join("\n").toLowerCase();

function timelineDays(entries: readonly Entry[]): { day: string; rows: Row[] }[] {
  const byId = new Map(entries.map((each) => [each.id, each]));
  const headOf = (each: Entry) => {
    const seen = new Set<string>();
    while (each.replacedBy && byId.has(each.replacedBy) && !seen.has(each.id)) {
      seen.add(each.id);
      each = byId.get(each.replacedBy)!;
    }
    return each;
  };
  const ordered = [...entries].reverse().sort((a, b) => entryTime(b) - entryTime(a));
  const rows = new Map<Entry, Row>();
  for (const each of ordered) {
    const head = headOf(each);
    const row = rows.get(head) ?? { ...head, older: [], hay: "" };
    rows.set(head, row);
    if (head !== each) row.older.push(each);
  }
  const days = new Map<string, Row[]>();
  for (const each of ordered) {
    const row = rows.get(each);
    if (!row) continue;
    row.hay = [row, ...row.older].map(hayOf).join("\n");
    const key = dayOf(entryStamp(row) || row.id);
    const day = days.get(key);
    if (day) day.push(row);
    else days.set(key, [row]);
  }
  // built newest first so replaced picks list newest first; drawn oldest first, down to the newest
  return [...days].reverse().map(([day, list]) => ({ day, rows: list.toReversed() }));
}

// Drawn only while the bot has no picks: never saved, sent or counted.
function sampleDays(t: (key: MessageKey) => string) {
  const now = new Date();
  // two local calendar days, so a demo opened just after midnight still reads yesterday and today
  const yesterday = (hour: number, minute: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, hour, minute).getTime();
  const today = (ago: number, order: number) => Math.max(now.getTime() - ago * 60_000, new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() + order);
  const pick = (id: string, at: number, key: string, picked: string, over: string[]): Entry => ({ id, at, key, picked, over, overPictures: [], files: [], tweaks: [] });
  return timelineDays([
    pick("sample-name", yesterday(15, 20), t("timeline.sampleName"), "Wink", ["Nova", "Pilot"]),
    pick("sample-settings", yesterday(15, 55), t("timeline.sampleSettings"), t("timeline.sampleSidePanel"), [t("timeline.sampleFullPage")]),
    pick("sample-font", yesterday(16, 25), t("timeline.sampleFont"), t("timeline.sampleMedium"), [t("timeline.sampleSmall"), t("timeline.sampleLarge")]),
    pick("sample-theme", today(40, 0), t("timeline.sampleTheme"), t("timeline.sampleDark"), [t("timeline.sampleLight")]),
    pick("sample-tour", today(12, 1), t("timeline.sampleTour"), t("timeline.sampleShortTour"), [t("timeline.sampleSkip")]),
    pick("sample-ship", today(2, 2), t("timeline.sampleShip"), t("timeline.sampleToday"), [t("timeline.sampleTomorrow")]),
  ]);
}

function dayLabel(day: string, now: Date, t: (key: MessageKey) => string, locale: LocaleId): [string, string] {
  const [year, month, date] = day.split("-").map(Number);
  const at = new Date(year!, month! - 1, date!);
  const ago = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - at.getTime()) / 86_400_000);
  const weekday = at.toLocaleDateString(localeTag(locale), { weekday: "short" });
  const shown = when(day, now);
  return ago === 0 ? [t("chat.today"), `${weekday} ${shown}`] : ago === 1 ? [t("chat.yesterday"), `${weekday} ${shown}`] : [weekday, shown];
}

const ZOOM = { min: 0.3, max: 2.5 };
const SLOP = 4;
const KEY_PAN = 40;
const GLIDE_MS = 360;
const ARROWS = new Map<string, [number, number]>([["ArrowLeft", [1, 0]], ["ArrowRight", [-1, 0]], ["ArrowUp", [0, 1]], ["ArrowDown", [0, -1]]]);
// Hundreds of picks mount in one task too slowly, so the newest draw first and the rest follow a batch a frame.
const FIRST = 8;
const BATCH = 24;
// The sheet stops at its own edges, so a fling never leaves an empty canvas.
// the sheet keeps this much room at the left and top, clear of the Oldest pill
const PAD = { x: 4, y: 44 };
const edge = (size: number, room: number, at: number, start: number) => Math.min(start, Math.max(Math.min(start, room - size), at));
const LINE = "color-mix(in srgb, var(--color-ink-secondary) 80%, transparent)";
const WON = "var(--color-success)";
const OUT = "var(--color-danger)";

function seeded(text: string) {
  let seed = [...text].reduce((hash, char) => Math.imul(hash ^ char.charCodeAt(0), 16_777_619), 2_166_136_261);
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function smooth(points: [number, number][]) {
  const f = (n: number) => n.toFixed(1);
  let d = `M${f(points[0]![0])} ${f(points[0]![1])}`;
  for (let i = 0; i < points.length - 1; i += 1) {
    const [p0, p1, p2] = [points[i - 1] ?? points[i]!, points[i]!, points[i + 1]!];
    const p3 = points[i + 2] ?? p2;
    d += ` C${f(p1[0] + (p2[0] - p0[0]) / 6)} ${f(p1[1] + (p2[1] - p0[1]) / 6)} ${f(p2[0] - (p3[0] - p1[0]) / 6)} ${f(p2[1] - (p3[1] - p1[1]) / 6)} ${f(p2[0])} ${f(p2[1])}`;
  }
  return d;
}

function penCurve(r: () => number, x1: number, y1: number, x2: number, y2: number, amp = 1.3) {
  const points: [number, number][] = [];
  const dy = y2 - y1;
  for (let i = 0; i <= 10; i += 1) {
    const t = i / 10;
    const u = 1 - t;
    const x = u * u * u * x1 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x2;
    const y = u * u * u * y1 + 3 * u * u * t * (y1 + dy * 0.55) + 3 * u * t * t * (y2 - dy * 0.55) + t * t * t * y2;
    const jitter = i === 0 || i === 10 ? 0.6 : amp;
    points.push([x + (r() - 0.5) * 2 * jitter, y + (r() - 0.5) * jitter]);
  }
  return smooth(points);
}

function penLine(r: () => number, x1: number, y1: number, x2: number, y2: number, amp = 1.4) {
  const points: [number, number][] = [];
  const bow = (r() - 0.5) * 5;
  const length = Math.hypot(y2 - y1, x2 - x1) || 1;
  for (let i = 0; i <= 5; i += 1) {
    const t = i / 5;
    const b = Math.sin(Math.PI * t) * bow;
    points.push([x1 + (x2 - x1) * t - ((y2 - y1) / length) * b + (r() - 0.5) * amp, y1 + (y2 - y1) * t + ((x2 - x1) / length) * b + (r() - 0.5) * amp]);
  }
  return smooth(points);
}

function penLoop(r: () => number, cx: number, cy: number, rx: number, ry: number) {
  const points: [number, number][] = [];
  const from = -2.3 + r() * 0.4;
  let wobble = 0;
  for (let i = 0; i <= 30; i += 1) {
    const t = i / 30;
    const a = from + (Math.PI * 2 + 0.55) * t;
    wobble = (wobble + (r() - 0.5) * 0.03) * 0.9;
    const k = 1 + wobble + t * 0.07;
    points.push([cx + Math.cos(a) * rx * k, cy + Math.sin(a) * ry * k * (1 - t * 0.03)]);
  }
  return smooth(points);
}

// Pen strokes over the laid-out sheet: branches from each question, the pick circled, the rest struck, and a line down to the next pick.
function drawInk(sheet: HTMLElement, ink: SVGSVGElement, width: number, height: number, originY = 0, inkHeight = height) {
  const box = (el: HTMLElement) => {
    let x = 0;
    let y = 0;
    // SAFETY: an HTML element's offsetParent is an HTML element, or null past the root.
    for (let node: HTMLElement | null = el; node && node !== sheet; node = node.offsetParent as HTMLElement | null) {
      x += node.offsetLeft;
      y += node.offsetTop;
    }
    return { x, y: y - originY, w: el.offsetWidth, h: el.offsetHeight };
  };
  const paths: string[] = [];
  let above: { x: number; y: number } | null = null;
  const stacked = sheet.hasAttribute("data-stacked");
  for (const pick of sheet.querySelectorAll<HTMLElement>("[data-timeline-pick]")) {
    const r = seeded(pick.dataset.timelinePick!);
    const add = (kind: string, d: string, color: string, width: number, extra = "") => paths.push(`<path data-ink="${kind}" d="${d}" stroke="${color}" stroke-width="${width}"${extra}/>`);
    const old = pick.hasAttribute("data-old");
    const label = box(pick.querySelector<HTMLElement>("[data-label]")!);
    const lx = label.x + label.w / 2;
    const ly = label.y + label.h;
    const won = box(pick.querySelector<HTMLElement>("[data-won] > .timeline-pic")!);
    const wx = won.x + won.w / 2;
    if (above && !old) add("link", penCurve(r, above.x, above.y, lx, label.y - 2, 1.2), LINE, 1.5);
    for (const el of pick.querySelectorAll<HTMLElement>("[data-timeline-out] > .timeline-pic")) {
      const out = box(el);
      const ox = out.x + out.w / 2;
      add("branch", penCurve(r, lx, ly + 2, ox, out.y - 4), LINE, 1.4);
      add("branch", penCurve(r, lx + 0.8, ly + 2, ox + 0.6, out.y - 4, 0.7), LINE, 0.7);
      // no mark above a struck option, the X already says it; the draw stays so the strokes after it keep their wobble
      penLine(r, ox - 8, out.y - 9, ox + 8, out.y - 6, 1);
      add("strike", penLine(r, out.x + 4, out.y + 6, out.x + out.w - 4, out.y + out.h - 6), OUT, 2.2, ' opacity=".9"');
      add("strike", penLine(r, out.x + out.w - 6, out.y + 8, out.x + 6, out.y + out.h - 10), OUT, 2.2, ' opacity=".9"');
    }
    const color = old ? LINE : WON;
    const rx = won.w / 2 + 13;
    const ry = won.h / 2 + 14;
    add("branch", penCurve(r, lx, ly + 2, wx, won.y - 14), color, 2.2);
    add("branch", penCurve(r, lx - 0.7, ly + 2, wx + 0.5, won.y - 14, 0.8), color, 1);
    add(old ? "replaced" : "ring", penLoop(r, wx, won.y + won.h / 2, rx, ry), color, 2.6, old ? ' stroke-dasharray="5 5"' : "");
    if (!old) add("ring", penLoop(r, wx + 1, won.y + won.h / 2 - 1, rx - 2, ry - 1), color, 1.1, ' opacity=".6"');
    const note = pick.querySelector<HTMLElement>(".timeline-note");
    let below = 0;
    if (note) {
      const n = box(note);
      // beside the results the notes sit under the pick, so the line drops to them and the next pick's line starts below them
      if (n.y > won.y + won.h) {
        add("note", penLine(r, wx, won.y + won.h / 2 + ry + 1, n.x + n.w / 2, n.y - 3, 0.7), LINE, 1.2, ' stroke-dasharray="4 4"');
        const notes = box(pick.querySelector<HTMLElement>(".timeline-notes")!);
        below = notes.y + notes.h + 4;
      } else add("note", penLine(r, wx + rx - 2, won.y + won.h / 2 - 10, n.x - 4, n.y + 18, 1), LINE, 1.2, ' stroke-dasharray="4 5"');
    }
    const caption = pick.querySelector<HTMLElement>("[data-won] > .timeline-caption");
    let bottom = Math.max(won.y + won.h / 2 + ry + 2, caption ? box(caption).y + box(caption).h + 6 : 0, below);
    const result = pick.querySelector<HTMLElement>("[data-result]");
    if (result) {
      const card = box(result);
      if (stacked) {
        add("result", penLine(r, wx, bottom, wx, card.y, 0.7), LINE, 1.5);
        bottom = card.y + card.h;
      } else {
        const y = label.y + Math.min(label.h, card.h) / 2;
        add("result", penLine(r, label.x + label.w, y, card.x, y, 0.7), LINE, 1.5);
      }
    }
    if (!old || stacked) above = { x: wx, y: bottom };
    if (old) continue;
    // each open replaced pick hangs below its newer one on a dashed line
    if (pick.nextElementSibling?.classList.contains("timeline-old")) {
      const left = Math.min(...[...pick.querySelectorAll<HTMLElement>(".timeline-option")].map((el) => box(el).x)) - 22;
      const my = label.y + label.h / 2;
      for (let next: Element | null = pick.nextElementSibling; next?.classList.contains("timeline-old"); next = next.nextElementSibling) {
        const to = box(next.querySelector<HTMLElement>("[data-label]")!);
        const route: [number, number][] = [[label.x, my], [left + 6, my + 8], [left, my + 60], [left - 2, to.y - 40], [left + 8, to.y + to.h / 2 - 4], [to.x - 2, to.y + to.h / 2]];
        add("route", smooth(route.map(([x, y], i) => (i && i < route.length - 1 ? [x + (r() - 0.5) * 2, y + (r() - 0.5) * 2] : [x, y]))), LINE, 1.3, ' stroke-dasharray="6 6"');
      }
    }
  }
  ink.style.top = originY ? `${originY}px` : "";
  ink.setAttribute("width", String(width));
  ink.setAttribute("height", String(inkHeight));
  // only numbers and token names go in, never the user's words
  ink.innerHTML = paths.join("");
}

type PaneProps = { botId: string; threadId: string; project?: string | null; maximized: boolean; closing: boolean; profileName?: string; kept?: KeptTab; preloading?: boolean };

export const TimelinePane = keptPane(function TimelinePane(props: PaneProps) {
  const [viewing, setViewing] = useState<PreviewImage | null>(null);
  const [pick, setPick] = useState<MediaReference[]>([]);
  const view = useMemo(() => (path: string, threadId: string, opener: HTMLElement) => {
    opener.focus({ preventScroll: true });
    const buttons = [...(opener.closest(".timeline-detail")?.querySelectorAll<HTMLElement>("[data-path]") ?? [opener])].filter((button) => fileOpen(button.dataset.path!) === "picture");
    const pictures = buttons.map(({ dataset }, i) => ({ src: pictureSrc(threadId, dataset.path!), name: showName(dataset.path!), id: String(i), messageId: threadId }));
    setPick(pictures);
    const selected = pictures[buttons.indexOf(opener)];
    if (selected) setViewing(selected);
    else openFile({ path, threadId, src: pictureSrc(threadId, path) }, { view: setViewing });
  }, []);
  return (
    <ViewPicture.Provider value={view}>
      <Picks {...props} />
      {viewing && (
        <MediaViewer image={viewing} onClose={() => setViewing(null)} previous={Boolean(adjacentMedia(pick, viewing, -1))} next={Boolean(adjacentMedia(pick, viewing, 1))}
          onNavigate={(direction) => setViewing((current) => current && (adjacentMedia(pick, current, direction) ?? current))} />
      )}
    </ViewPicture.Provider>
  );
});

interface Read { entries: Entry[] | null; more?: boolean; lanes?: boolean }
const UNREAD: Answer<Read> = { shown: { entries: null } };
const lastPicks = new Kept<Read>();

function Picks({ botId, threadId, project, maximized, closing, profileName, kept, preloading }: PaneProps) {
  const { t } = useI18n();
  const chat = [botId, project, threadId].join("\0");
  const [{ shown: { entries, more, lanes: anyLane }, confirmed }, setRead] = useState<Answer<Read>>(() => lastPicks.get(chat) ?? UNREAD);
  const [failedRead, setFailedRead] = useState<{ save: number; preloaded: boolean } | null>(null);
  const [saves, setSaves] = useState(0);
  const [reloadOnOpen, setReloadOnOpen] = useState(false);
  const failed = failedRead?.save === saves;
  if (!preloading && failed && failedRead.preloaded && !reloadOnOpen) {
    setReloadOnOpen(true);
    setFailedRead(null);
  }
  const [query, setTyped] = useState(() => queries.get(botId)?.shown ?? "");
  const setQuery = (next: string) => {
    queries.set(botId, next);
    setTyped(next);
  };
  const phone = useIsPhone();
  const [scope, setScoped] = useState<Scope>(() => scopes.get(botId)?.shown ?? "all");
  const setScope = (next: Scope) => {
    scopes.set(botId, next);
    setScoped(next);
  };
  useEffect(() => watchMemorySave(botId, () => setSaves((count) => count + 1)), [botId]);
  const readFailed = () => { if (failed) setSaves((count) => count + 1); };
  useWhenHere(useConnected(), !kept, readFailed);
  useWhenBack(!kept, readFailed);

  const isPreloading = useEffectEvent(() => Boolean(preloading));
  useEffect(() => {
    let alive = true;
    const preloaded = isPreloading();
    setRead(stale);
    const fail = () => {
      setRead(UNREAD);
      setFailedRead({ save: saves, preloaded });
    };
    const path = `/api/bots/${encodeURIComponent(botId)}/memory/topics/decisions.md`;
    const first = lastPicks.get(chat) ? request(path) : request(`${path}?newest`).then((body) => {
      const { data } = topic.safeParse(body);
      if (!alive || !data?.more) return body;
      setRead({ shown: data });
      return request(path);
    });
    first.then(
      (body) => {
        if (!alive) return;
        const parsed = topic.safeParse(body);
        if (!parsed.success) return fail();
        setRead(({ shown }) => {
          const next = { entries: keepUnchanged(shown.entries ?? undefined, parsed.data.entries) };
          lastPicks.set(chat, next);
          return fresh(next);
        });
        setFailedRead(null);
      },
      (error: { status?: number }) => {
        if (!alive) return;
        if (error.status === 404) {
          lastPicks.delete(chat);
          setRead(fresh<Read>({ entries: [] }));
          setFailedRead(null);
        } else fail();
      },
    );
    return () => { alive = false; };
  }, [botId, saves, reloadOnOpen, threadId, chat]);

  const lanes = anyLane || entries?.some((each) => each.expect || each.actual);
  const sample = entries?.length === 0;
  const days = useMemo(() => {
    if (sample) return sampleDays(t);
    if (!entries) return [];
    if (!lanes || scope === "all") return timelineDays(entries);
    return timelineDays(entries.map((each) => each.project === (project ?? "") || each.thread === threadId ? each : { ...each, expect: undefined, actual: undefined }));
  }, [entries, lanes, project, sample, scope, t, threadId]);
  const needle = useDeferredValue(query).trim().toLowerCase();
  const shown = useMemo(() => (needle ? days.map((day) => ({ ...day, rows: day.rows.filter((row) => row.hay.includes(needle)) })).filter((day) => day.rows.length > 0) : days), [days, needle]);
  const you = profileName || t("chrome.you");
  const sheetLanes = useMemo(() => lanes ? { phone } : undefined, [lanes, phone]);

  return (
    <div className="verify-watch-frame timeline-pane" data-maximized={maximized || undefined} data-kept={kept} inert={kept ? true : undefined} data-results={lanes || undefined} data-phone={(lanes && phone) || undefined} aria-busy={(!confirmed && !failed) || undefined} data-sample={sample || undefined}>
      {!entries
        ? <p role="status" className="show-media-empty">{t(failed ? "errors.request" : "show.loading")}</p>
        : sample
          ? (
            <>
              <div className="timeline-sample">
                <small className={DEMO_CHIP}>{t("timeline.sample")}</small>
                <p className="show-media-empty">{t("timeline.empty")}</p>
              </div>
              <Canvas key="sample" days={days} needle="" botId={botId} threadId={threadId} you={you} closing={closing} kept={kept === true} />
            </>
          )
          : (
            <>
              <label className="timeline-search">
                <Search size={14} aria-hidden="true" />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Escape" || !query) return;
                    event.preventDefault();
                    setQuery("");
                  }}
                  placeholder={t("timeline.search")}
                  aria-label={t("timeline.search")}
                />
                {lanes && <ScopeToggle scope={scope} onChange={setScope} />}
              </label>
              {shown.length === 0
                ? <p className="show-media-empty">{t(more ? "show.loading" : "find.noResults")}</p>
                : <Canvas days={shown} needle={needle} botId={botId} threadId={threadId} you={you} closing={closing} kept={kept === true} lanes={sheetLanes} scope={scope} />}
            </>
          )}
    </div>
  );
}

// where the sheet sits with its newest pick at the bottom of the pane, or at the top if it is shorter
const pinY = (boxH: number, sheetH: number, scale: number, top = PAD.y) => Math.min(top, boxH - sheetH * scale);
const NO_OLDER: readonly Entry[] = [];

interface WinState {
  list: string;
  virtual: boolean;
  start: number;
  end: number;
  count: number;
  settled: boolean;
}

type Anchor = { id: string; top: number };

function slotOffsetTop(el: HTMLElement, idx: number, padTop: number): number {
  if (idx === 0) return padTop;
  const prev = el.previousElementSibling;
  return prev instanceof HTMLElement && prev.classList.contains("timeline-day") ? prev.offsetTop : el.offsetTop;
}

const Canvas = memo(function Canvas({ days, needle, botId, threadId, you, closing, kept, lanes, scope }: { days: Day[]; needle: string; botId: string; threadId: string; you: string; closing: boolean; kept?: boolean; lanes?: Lanes; scope?: Scope }) {
  const { t, locale } = useI18n();
  const top = PAD.y;
  const list = `${needle}\n${scope ?? "all"}`;
  const padTop = lanes ? (lanes.phone ? 10 : 14) : 20;
  const padBottom = lanes ? (lanes.phone ? 36 : 32) : 40;
  const frame = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const ink = useRef<SVGSVGElement>(null);
  const topSpacer = useRef<HTMLDivElement>(null);
  const bottomSpacer = useRef<HTMLDivElement>(null);
  const inkSize = useRef<{ width: number; height: number; key: string } | null>(null);
  const hidden = useRef(kept);
  const zoom = useRef<HTMLElement>(null);
  const zoomLabel = useRef("");
  const metrics = useRef({ sheetW: 0, sheetH: 0, boxW: 0, boxH: 0 });
  const view = useRef<View | null>(null);
  const pinned = useRef(false);
  const gliding = useRef(0);
  const anchor = useRef<{ idx: number; domTop: number } | null>(null);
  const laid = useRef<{ rows: string; first: string; height: number; opened: ReadonlySet<string> | null; virtual: boolean; days: Day[] | null; anchors: Anchor[]; lanes?: Lanes }>({
    rows: "", first: "", height: 0, opened: null, virtual: false, days: null, anchors: [],
  });
  const searched = useRef(list);
  const wasClosing = useRef(closing);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const dragged = useRef(false);
  const [touch] = useState(() => window.matchMedia?.("(pointer: coarse)").matches ?? false);
  const [opened, setOpened] = useState(() => new Set([...folds.keys()].filter((key) => folds.get(key)?.shown && key.startsWith(`${botId}:`)).map((key) => key.slice(botId.length + 1))));
  const toggle = useCallback((id: string) => setOpened((now) => {
    const next = new Set(now);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    folds.set(`${botId}:${id}`, next.has(id));
    return next;
  }), [botId]);
  // A replaced pick holding the searched words opens while searching, over the user's own folds.
  const matched = useMemo(() => new Set(needle ? days.flatMap((day) => day.rows.flatMap((row) => row.older.filter((each) => hayOf(each).includes(needle)).map((each) => each.id))) : []), [days, needle]);
  const [shut, setShut] = useState<{ needle: string; ids: ReadonlySet<string> }>(() => ({ needle, ids: new Set() }));
  if (shut.needle !== needle) setShut({ needle, ids: new Set() });
  const open = useMemo(() => {
    if (!matched.size) return opened;
    const next = new Set(opened);
    for (const id of matched) if (shut.ids.has(id)) next.delete(id); else next.add(id);
    return next;
  }, [matched, opened, shut]);
  const flip = useCallback((id: string) => {
    if (!matched.has(id)) return toggle(id);
    setShut((at) => {
      const ids = new Set(at.ids);
      if (ids.has(id)) ids.delete(id);
      else ids.add(id);
      return { ...at, ids };
    });
  }, [matched, toggle]);

  const counts = useMemo(() => {
    if (!lanes || lanes.phone) return;
    let picks = 0;
    let results = 0;
    for (const { rows } of days) {
      picks += rows.length;
      for (const row of rows) {
        if (row.expect || row.actual) results++;
        for (const each of row.older) {
          if (!open.has(each.id)) continue;
          picks++;
          if (each.expect || each.actual) results++;
        }
      }
    }
    return { picks, results };
  }, [days, lanes, open]);
  const total = useMemo(() => days.reduce((sum, day) => sum + day.rows.length, 0), [days]);
  const virtual = total > INLINE_MAX;
  const slots = useMemo(() => (virtual ? flattenPickSlots(days) : []), [days, virtual]);
  const unitCount = slots.length;

  const makeInitialWin = (): WinState => ({ list, virtual, start: Math.max(0, unitCount - FIRST), end: unitCount, count: unitCount, settled: false });
  const [win, setWin] = useState<WinState>(makeInitialWin);
  const resetWin = win.list !== list;
  let activeWin = win;
  if (resetWin) {
    activeWin = makeInitialWin();
  } else if (virtual !== win.virtual) {
    activeWin = virtual
      ? { list, virtual: true, start: Math.max(0, unitCount - INLINE_MAX - BATCH), end: unitCount, count: unitCount, settled: true }
      : { list, virtual: false, start: 0, end: 0, count: unitCount, settled: false };
  } else if (virtual && win.settled && unitCount !== win.count) {
    const atTail = win.end >= win.count;
    const extend = atTail && unitCount > win.count && unitCount - win.count <= BATCH && unitCount - win.start <= INLINE_MAX + BATCH;
    activeWin = { ...win, end: extend ? unitCount : Math.min(unitCount, win.end), count: unitCount };
  }
  if (activeWin !== win) setWin(activeWin);

  const [grow, setGrow] = useState(() => ({ needle, limit: FIRST }));
  const shrinkToInline = !resetWin && !virtual && win.virtual;
  const growLimit = grow.needle !== needle ? FIRST : shrinkToInline ? Math.max(grow.limit, INLINE_MAX) : grow.limit;
  if (grow.needle !== needle || growLimit !== grow.limit) setGrow({ needle, limit: growLimit });

  const winStart = virtual ? Math.max(0, Math.min(activeWin.start, Math.max(0, unitCount - 1))) : 0;
  const winEnd = virtual ? Math.max(Math.min(unitCount, winStart + 1), Math.min(unitCount, activeWin.end)) : unitCount;
  const winRef = useRef({ start: winStart, end: winEnd, settled: activeWin.settled });
  winRef.current = { start: winStart, end: winEnd, settled: activeWin.settled };

  const measured = useRef(new Map<string, number>());
  const unitKeys = useMemo(() => slots.map((slot) => {
    const foldKey = slot.row.older.length ? slot.row.older.filter((o) => open.has(o.id)).map((o) => o.id).join(",") : "";
    return `p:${lanes?.phone}:${slot.row.id}:${slot.dayStart ? 1 : 0}:${slot.row.tweaks.length}:${locale}:${foldKey}:${slot.row.expect ?? ""}:${slot.row.actual?.text ?? ""}`;
  }), [lanes, locale, open, slots]);

  const heightsRef = useRef<number[]>([]);
  const heights = useMemo(() => {
    const next = slots.map((slot, i) => measured.current.get(unitKeys[i]!) ?? estimatePickHeight(slot.row, slot.dayStart, open, Boolean(lanes), lanes?.phone));
    heightsRef.current = next;
    return next;
  }, [lanes, open, slots, unitKeys]);

  const topPad = virtual && winStart > 0 ? Math.round(sumRange(heights, 0, winStart)) : 0;
  const bottomPad = virtual && winEnd < unitCount ? Math.round(sumRange(heights, winEnd, unitCount)) : 0;
  const padRef = useRef({ topPad, bottomPad });
  padRef.current = { topPad, bottomPad };

  const drawn = useMemo(() => {
    if (virtual) return [];
    let left = growLimit;
    return [...days].reverse().flatMap((day) => {
      const rows = day.rows.slice(Math.max(0, day.rows.length - left));
      left -= rows.length;
      return rows.length ? [{ ...day, rows }] : [];
    }).reverse();
  }, [days, growLimit, virtual]);

  const pickSections = useMemo(() => slicePickSections(slots, winStart, winEnd), [slots, winEnd, winStart]);

  useEffect(() => {
    if (virtual || grow.limit >= total) return;
    const id = requestAnimationFrame(() => setGrow((at) => ({ ...at, limit: at.limit + BATCH })));
    return () => cancelAnimationFrame(id);
  }, [grow, total, virtual]);

  const now = new Date();
  const olderFor = useCallback((row: Row): readonly Entry[] => {
    if (!row.older.length) return NO_OLDER;
    const list = row.older.filter((each) => open.has(each.id));
    return list.length ? list : NO_OLDER;
  }, [open]);

  const sideBySide = lanes && !lanes.phone;
  const laneBounds = useRef<{ top: number; bottom: number; left: number; right: number }[]>([]);
  const readMetrics = useCallback(() => {
    const box = frame.current!;
    const el = sheet.current!;
    const next = { sheetW: el.offsetWidth, sheetH: el.offsetHeight, boxW: box.clientWidth, boxH: box.clientHeight };
    if (!sideBySide) laneBounds.current = [];
    else {
      laneBounds.current = Array.from(el.querySelectorAll<HTMLElement>(".timeline-left, .timeline-result"), (lane) => {
        return { top: lane.offsetTop, bottom: lane.offsetTop + lane.offsetHeight, left: lane.offsetLeft, right: lane.offsetLeft + lane.offsetWidth };
      });
    }
    metrics.current = next;
    return next;
  }, [sideBySide]);

  const syncWindowRef = useRef<(at: View, boxH: number, force?: boolean, keepAnchor?: boolean) => void>(() => {});
  syncWindowRef.current = (at: View, boxH: number, force = false, keepAnchor = true) => {
    if (!virtual || hidden.current) return;
    const hs = heightsRef.current;
    if (!hs.length) return;
    const headH = lanes && !lanes.phone ? 32 : 0;
    const offsetBase = padTop + headH;
    const viewTop = -at.y / at.scale;
    const viewBottom = (Math.max(600, boxH) - at.y) / at.scale;
    const cur = winRef.current;
    if (!force && cur.settled && windowCoversViewport(hs, cur, viewTop, viewBottom, offsetBase)) return;

    const next = computeWindow(hs, viewTop, viewBottom, offsetBase);
    if (!force && cur.settled && next.start === cur.start && next.end === cur.end) return;

    if (keepAnchor && !pinned.current && !gliding.current && !anchor.current && sheet.current) {
      const mounted = sheet.current.querySelectorAll<HTMLElement>("[data-slot]");
      let chosen: { idx: number; domTop: number } | null = null;
      for (const el of mounted) {
        const idx = Number(el.dataset.slot);
        const domTop = slotOffsetTop(el, idx, padTop);
        chosen = { idx, domTop };
        if (domTop >= viewTop) break;
      }
      anchor.current = chosen;
    }
    setWin({ list, virtual: true, start: next.start, end: next.end, count: unitCount, settled: true });
  };

  useEffect(() => {
    if (!virtual || activeWin.settled || kept) return;
    const id = requestAnimationFrame(() => {
      if (view.current) syncWindowRef.current(view.current, metrics.current.boxH, true);
    });
    return () => cancelAnimationFrame(id);
  }, [activeWin.settled, kept, list, virtual]);

  const show = useCallback((next: View, free = false, sync = true) => {
    if (![next.x, next.y, next.scale].every(Number.isFinite)) return;
    const m = metrics.current.boxW > 0 && metrics.current.sheetH > 0 ? metrics.current : readMetrics();
    const width = m.sheetW * next.scale;
    const height = m.sheetH * next.scale;
    const y = free || !m.boxW ? next.y : edge(height, m.boxH, next.y, top);
    let x = !m.boxW || (free && next.x >= 0) ? next.x : edge(width, m.boxW, next.x, PAD.x);
    // At high zoom a vertical move can leave only the empty half of a day on screen.
    if (laneBounds.current.length && width > m.boxW && (free || y !== view.current?.y || next.scale !== view.current?.scale)) {
      const visible = laneBounds.current.filter((lane) => y + lane.bottom * next.scale > top && y + lane.top * next.scale < m.boxH);
      if (visible.length && !visible.some((lane) => x + lane.right * next.scale > 0 && x + lane.left * next.scale < m.boxW)) {
        const lane = visible[0]!;
        x = edge(width, m.boxW, (m.boxW - (lane.left + lane.right) * next.scale) / 2, PAD.x);
      }
    }
    const kept = { x, y, scale: next.scale };
    view.current = kept;
    pinned.current = kept.y <= m.boxH - height + 1;
    sheet.current!.style.transform = `translate(${kept.x}px, ${kept.y}px) scale(${kept.scale})`;
    const label = `${Math.round(kept.scale * 100)}%`;
    if (zoomLabel.current !== label) {
      zoomLabel.current = label;
      zoom.current!.textContent = label;
    }
    if (sync) syncWindowRef.current(kept, m.boxH);
  }, [readMetrics, top]);

  // will-change pins the sheet's bitmap at the scale it first painted, so it is set only while a drag or glide moves it.
  // Below 1.5x Chromium draws subpixel text only off a layer, so a lift there would flicker the text to grayscale and back.
  // That follows the display scale; devicePixelRatio also carries the desktop window zoom, and under 1.5x it shifts grey text on a layer too.
  const lift = useCallback((on: boolean) => {
    const scale = devicePixelRatio / (window.ogb?.zoomFactor?.() ?? 1);
    if (sheet.current) sheet.current.style.willChange = on && Math.round(Math.min(scale, devicePixelRatio) * 100) >= 150 ? "transform" : "";
  }, []);

  const toOldest = useRef(false);
  const stopGlide = useCallback((goOn = false) => {
    toOldest.current &&= goOn;
    if (!gliding.current) return;
    cancelAnimationFrame(gliding.current);
    gliding.current = 0;
    lift(false);
  }, [lift]);

  // the newest end is read each frame, so a pick landing mid-glide is still where it ends
  const glideTo = useCallback((end: "oldest" | "newest") => {
    stopGlide();
    toOldest.current = end === "oldest";
    anchor.current = null;
    const at = view.current!;
    if (!virtual) {
      // the older rows lay out first, so the move below starts from the expanded sheet
      if (end === "oldest") flushSync(() => setGrow((cur) => (cur.limit < total ? { ...cur, limit: total } : cur)));
    } else if (reducedMotion()) {
      const m = metrics.current.boxW > 0 && metrics.current.sheetH > 0 ? metrics.current : readMetrics();
      const targetY = end === "oldest" ? top : pinY(m.boxH, m.sheetH, at.scale, top);
      flushSync(() => syncWindowRef.current({ ...at, y: targetY }, m.boxH, true, false));
    }
    const goal = () => {
      const m = metrics.current.boxW > 0 && metrics.current.sheetH > 0 ? metrics.current : readMetrics();
      return end === "oldest" ? top : pinY(m.boxH, m.sheetH, view.current!.scale, top);
    };
    if (reducedMotion()) return show({ ...view.current!, y: goal() });
    lift(true);
    let began: number | undefined;
    let from = 0;
    const step = (now: number) => {
      began ??= now;
      if (now === began) from = view.current!.y;
      const done = Math.min(1, (now - began) / GLIDE_MS);
      show({ ...view.current!, y: from + (goal() - from) * (1 - (1 - done) ** 3) }, false, done < 1);
      if (done === 1) {
        anchor.current = null;
        // Flush the final window while gliding is still active so landing at oldest never shifts by pre-commit estimates.
        if (virtual) flushSync(() => syncWindowRef.current(view.current!, metrics.current.boxH, true, false));
        gliding.current = 0;
        lift(false);
      } else {
        gliding.current = requestAnimationFrame(step);
      }
    };
    gliding.current = requestAnimationFrame(step);
  }, [lift, readMetrics, show, stopGlide, top, total, virtual]);
  // Older picks can come in after "Oldest" was tapped.
  useEffect(() => { if (toOldest.current) glideTo("oldest"); }, [glideTo]);

  const zoomAt = useCallback((x: number, y: number, factor: number, at = view.current!) => {
    const scale = Math.min(ZOOM.max, Math.max(ZOOM.min, at.scale * factor));
    const ratio = scale / at.scale;
    // Keep the fitted Picks edge in view until the user pans across to the results.
    const left = sideBySide && at.x === PAD.x ? PAD.x : x - (x - at.x) * ratio;
    show({ scale, x: left, y: y - (y - at.y) * ratio });
  }, [show, sideBySide]);

  // A resize can land after React detached the sheet, so the refs may be gone.
  const redraw = useCallback((knownWidth?: number, knownHeight?: number) => {
    if (hidden.current || !sheet.current || !ink.current) return;
    const width = knownWidth ?? sheet.current.offsetWidth;
    const height = knownHeight ?? sheet.current.offsetHeight;
    const { topPad: tp, bottomPad: bp } = padRef.current;
    const key = virtual ? `${winRef.current.start}:${winRef.current.end}:${tp}` : "";
    if (inkSize.current?.width === width && inkSize.current.height === height && inkSize.current.key === key) return;
    const originY = virtual && tp > 0 ? Math.floor(tp) : 0;
    const inkHeight = virtual && (originY > 0 || bp > 0) ? Math.max(0, Math.ceil(height - originY - bp) + 80) : height;
    drawInk(sheet.current, ink.current, width, height, originY, inkHeight);
    inkSize.current = { width, height, key };
  }, [virtual]);
  const invalidateInk = useCallback(() => {
    inkSize.current = null;
    redraw();
  }, [redraw]);

  // Pins can move inside a sheet whose outer size stayed the same.
  useLayoutEffect(() => { inkSize.current = null; }, [drawn, pickSections, open, locale, t, you]);

  useLayoutEffect(() => {
    const revealed = hidden.current && !kept;
    hidden.current = kept;
    if (kept) {
      wasClosing.current ||= closing;
      return;
    }
    const m = readMetrics();
    const { sheetW: width, sheetH: height, boxW, boxH } = m;
    let anchorDelta = 0;
    const anchors: Anchor[] = [];
    if (sheet.current) {
      if (virtual) {
        const mounted = sheet.current.querySelectorAll<HTMLElement>("[data-slot]");
        const items: { idx: number; top: number }[] = [];
        for (const el of mounted) {
          const idx = Number(el.dataset.slot);
          items.push({ idx, top: slotOffsetTop(el, idx, padTop) });
          if (el.dataset.timelinePick) anchors.push({ id: el.dataset.timelinePick, top: el.offsetTop });
        }
        const tail = bottomSpacer.current ? bottomSpacer.current.offsetTop : height - padBottom;
        for (let i = 0; i < items.length; i += 1) {
          const cur = items[i]!;
          const nextTop = i + 1 < items.length ? items[i + 1]!.top : tail;
          const pitch = nextTop - cur.top;
          if (pitch > 0) {
            heightsRef.current[cur.idx] = pitch;
            const key = unitKeys[cur.idx];
            if (key) measured.current.set(key, pitch);
          }
          if (anchor.current && cur.idx === anchor.current.idx) anchorDelta = cur.top - anchor.current.domTop;
        }
      } else {
        // Walk children directly so non-virtual layout does not add selector queries on small sheets.
        for (const section of sheet.current.children) {
          if (section.tagName !== "SECTION") continue;
          for (const child of section.children) {
            if (child instanceof HTMLElement && child.dataset.timelinePick && !child.hasAttribute("data-old")) {
              anchors.push({ id: child.dataset.timelinePick, top: child.offsetTop });
            }
          }
        }
      }
      anchor.current = null;
    }

    // a phone's stacked lanes fill the pane's width at full size
    const fit = lanes?.phone ? 1 : Math.min(0.86, Math.max(0.62, width ? (boxW / width) * 1.06 : 1));
    const at = view.current;
    const reopened = wasClosing.current && !closing;
    const changed = searched.current !== list;
    const was = laid.current;
    const first = virtual
      ? `${winStart}:${winEnd}`
      : drawn[0]?.rows[0]?.id ?? "";
    const rows = `${first}\n${(virtual ? days : drawn).at(-1)?.rows.at(-1)?.id}\n${(virtual ? days : drawn).reduce((sum, day) => sum + day.rows.length, 0)}`;
    // the newest pick is at the bottom, so a view left there follows new picks down
    const floor = (scale: number) => pinY(boxH, height, scale, top);
    const anchorShift = (atView: View, scale = atView.scale) => {
      if (!was.anchors.length || !anchors.length) return 0;
      const byId = new Map(anchors.map((each) => [each.id, each.top]));
      const viewTop = (top - atView.y) / atView.scale;
      let chosen: Anchor | null = null;
      for (const prev of was.anchors) {
        if (!byId.has(prev.id)) continue;
        chosen = prev;
        if (prev.top >= viewTop) break;
      }
      return chosen ? byId.get(chosen.id)! * scale - chosen.top * atView.scale : 0;
    };
    let next: View;
    if (!at || reopened || changed) {
      stopGlide();
      const scale = !at || reopened || !needle ? fit : at.scale;
      next = { x: lanes?.phone ? 0 : PAD.x, y: floor(scale), scale };
    } else if (was.lanes !== lanes) {
      stopGlide();
      const y = pinned.current ? floor(fit) : edge(height * fit, boxH, at.y - anchorShift(at, fit), top);
      next = { x: lanes?.phone ? 0 : PAD.x, y, scale: fit };
    // the same picks keep the view, unless one grew (a tweak landed) while it sat on the newest pick
    } else if (!revealed && was.virtual === virtual && was.rows === rows && (was.height === height || was.opened !== open)) next = at;
    else if (pinned.current) next = { ...at, y: floor(at.scale) };
    // older picks mounting above keep a scrolled-up view on what it shows
    else if (virtual || was.virtual) {
      const delta = !gliding.current ? (anchorDelta * at.scale || (was.virtual !== virtual || was.days !== days ? anchorShift(at) : 0)) : 0;
      next = delta ? { ...at, y: edge(height * at.scale, boxH, at.y - delta, top) } : at;
    } else next = first === was.first ? at : { ...at, y: at.y - (height - was.height) * at.scale };
    laid.current = { rows, first, height, opened: open, virtual, days, anchors, lanes };
    wasClosing.current = closing;
    searched.current = list;
    if (reopened && virtual) {
      const headH = lanes && !lanes.phone ? 32 : 0;
      const viewTop = -next.y / next.scale;
      const viewBottom = (Math.max(600, boxH) - next.y) / next.scale;
      if (!windowCoversViewport(heightsRef.current, winRef.current, viewTop, viewBottom, padTop + headH)) {
        pinned.current = true;
        view.current = null;
        syncWindowRef.current(next, boxH, true, false);
        return;
      }
    }
    show(next, true, false);
    redraw(width, height);
    if (virtual && activeWin.settled && !gliding.current) syncWindowRef.current(view.current!, boxH);
  }, [activeWin.settled, closing, days, drawn, kept, lanes, list, locale, needle, open, padBottom, padTop, pickSections, readMetrics, redraw, show, stopGlide, t, top, unitKeys, virtual, winEnd, winStart, you]);

  useLayoutEffect(() => {
    const appearance = new MutationObserver(invalidateInk);
    appearance.observe(document.documentElement, { attributes: true, attributeFilter: ["data-skin", "data-shape"] });
    const fonts = document.fonts;
    fonts?.addEventListener("loadingdone", invalidateInk);
    return () => {
      appearance.disconnect();
      fonts?.removeEventListener("loadingdone", invalidateInk);
    };
  }, [invalidateInk]);

  useEffect(() => {
    const box = frame.current!;
    // a pane resize while the view sits on the newest pick keeps it there
    const resized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      if (hidden.current || !sheet.current) return;
      const m = readMetrics();
      redraw(m.sheetW, m.sheetH);
      const at = view.current;
      if (at && pinned.current) show({ ...at, y: pinY(m.boxH, m.sheetH, at.scale, top) }, true);
      else if (at) show(at, true);
    });
    resized?.observe(sheet.current!);
    resized?.observe(box);
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      stopGlide();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? (metrics.current.boxH || box.clientHeight) : 1;
      if (event.ctrlKey || event.metaKey) {
        const rect = box.getBoundingClientRect();
        return zoomAt(event.clientX - rect.left, event.clientY - rect.top, wheelZoomFactor(event.deltaY * unit));
      }
      const sideways = event.shiftKey && !event.deltaX;
      const at = view.current!;
      show({ ...at, x: at.x - (sideways ? event.deltaY : event.deltaX) * unit, y: at.y - (sideways ? 0 : event.deltaY) * unit });
    };
    const prevent = (event: Event) => event.preventDefault();
    box.addEventListener("wheel", onWheel, { passive: false });
    box.addEventListener("gesturestart", prevent);
    box.addEventListener("gesturechange", prevent);
    return () => {
      resized?.disconnect();
      box.removeEventListener("wheel", onWheel);
      box.removeEventListener("gesturestart", prevent);
      box.removeEventListener("gesturechange", prevent);
      stopGlide(true);
    };
  }, [readMetrics, redraw, show, stopGlide, top, zoomAt]);

  const spot = (event: ReactPointerEvent) => {
    const rect = frame.current!.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    stopGlide();
    if (!pointers.current.size) dragged.current = false;
    pointers.current.set(event.pointerId, spot(event));
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const last = pointers.current.get(event.pointerId);
    if (!last) return;
    const point = spot(event);
    const at = view.current!;
    if (event.pointerType === "mouse" && !event.buttons) return onPointerUp(event);
    if (pointers.current.size >= 2) {
      // SAFETY: two or more pointers are down, so the first two exist before and after this move.
      const [a, b] = [...pointers.current.values()] as [typeof point, typeof point];
      pointers.current.set(event.pointerId, point);
      // SAFETY: the same pointers, one of them moved.
      const [c, d] = [...pointers.current.values()] as [typeof point, typeof point];
      if (!dragged.current) {
        dragged.current = true;
        lift(true);
        frame.current!.setPointerCapture?.(event.pointerId);
      }
      const mid = { x: (c.x + d.x) / 2, y: (c.y + d.y) / 2 };
      // one clamp after both the move and the zoom, so an edge never eats the move
      zoomAt(mid.x, mid.y, Math.hypot(c.x - d.x, c.y - d.y) / (Math.hypot(a.x - b.x, a.y - b.y) || 1), { ...at, x: at.x + mid.x - (a.x + b.x) / 2, y: at.y + mid.y - (a.y + b.y) / 2 });
      return;
    }
    if (!dragged.current) {
      if (Math.hypot(point.x - last.x, point.y - last.y) < SLOP) return;
      dragged.current = true;
      lift(true);
      frame.current!.setPointerCapture?.(event.pointerId);
      frame.current!.dataset.grabbing = "";
    }
    pointers.current.set(event.pointerId, point);
    show({ ...at, x: at.x + point.x - last.x, y: at.y + point.y - last.y });
  };
  // also ends a mouse drag whose mouse-up the page never saw
  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    pointers.current.delete(event.pointerId);
    if (pointers.current.size) return;
    delete frame.current!.dataset.grabbing;
    lift(false);
  };

  return (
    <div
      ref={frame}
      className="timeline-canvas"
      style={{ "--timeline-top": `${top}px` } as React.CSSProperties}
      data-no-swipe
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDragStart={(event) => event.preventDefault()}
      // a drag that ends on a picture is not a click on it; a key press is
      onClickCapture={(event) => {
        if (!dragged.current || event.detail === 0) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      // the arrow keys move the canvas, so a keyboard reaches a quote no tab stop brings into view
      onKeyDown={(event) => {
        const step = ARROWS.get(event.key);
        if (!step || event.altKey || event.ctrlKey || event.metaKey) return;
        event.preventDefault();
        stopGlide();
        const at = view.current!;
        show({ ...at, x: at.x + step[0] * KEY_PAN, y: at.y + step[1] * KEY_PAN });
      }}
      onFocus={(event) => {
        if (!(event.target instanceof HTMLElement) || !event.target.matches(":focus-visible") || event.target.dataset.end) return;
        const to = event.target.getBoundingClientRect();
        const box = frame.current!.getBoundingClientRect();
        if (to.top >= box.top + top && to.bottom <= box.bottom && to.left >= box.left && to.right <= box.right) return;
        const at = view.current!;
        show({ ...at, x: at.x + box.left + box.width / 2 - (to.left + to.width / 2), y: at.y + box.top + box.height / 2 - (to.top + to.height / 2) });
      }}
    >
      <Redraw.Provider value={invalidateInk}>
        <div ref={sheet} className="timeline-sheet" data-stacked={lanes?.phone || undefined}>
          <svg ref={ink} className="timeline-ink" aria-hidden="true" />
          {counts && <LaneHead {...counts} />}
          {topPad > 0 && (
            <div
              ref={topSpacer}
              className="timeline-spacer"
              style={{
                height: topPad,
                // Negative margin cancels the uncollapsed 6px top margin of a day heading after a spacer.
                marginBottom: !lanes && slots[winStart]?.dayStart ? -6 : undefined,
              }}
              aria-hidden="true"
            />
          )}
          {virtual
            ? pickSections.map(({ day, showHeading, slots: secSlots }) => {
                const [name, date] = day ? dayLabel(day, now, t, locale) : [];
                return (
                  <section key={day} className={lanes ? "timeline-result-day" : undefined}>
                    {showHeading && day && <h3 data-timeline-day={day} className="timeline-day"><b>{name}</b> · {date}</h3>}
                    {secSlots.map(({ row, index }: PickSlot<Row>) => <Decision key={row.id} slot={index} row={row} openOlder={olderFor(row)} toggle={flip} threadId={threadId} you={you} />)}
                  </section>
                );
              })
            : drawn.map(({ day, rows }) => {
                const [name, date] = day ? dayLabel(day, now, t, locale) : [];
                return (
                  <section key={day} className={lanes ? "timeline-result-day" : undefined}>
                    {day && <h3 data-timeline-day={day} className="timeline-day"><b>{name}</b> · {date}</h3>}
                    {rows.map((row) => <Decision key={row.id} row={row} openOlder={olderFor(row)} toggle={flip} threadId={threadId} you={you} />)}
                  </section>
                );
              })}
          {bottomPad > 0 && (
            <div
              ref={bottomSpacer}
              className="timeline-spacer"
              style={{ height: bottomPad }}
              aria-hidden="true"
            />
          )}
        </div>
      </Redraw.Provider>
      <p className="timeline-hint">{t(touch ? "timeline.hintTouch" : "timeline.hintMouse")}<b ref={zoom} /></p>
      <button type="button" className="timeline-hint" data-end="oldest" aria-label={t("timeline.goOldest")} onClick={() => glideTo("oldest")}>{t("timeline.oldest")}</button>
      <button type="button" className="timeline-hint" data-end="newest" aria-label={t("timeline.goNewest")} onClick={() => glideTo("newest")}>{t("timeline.newest")}</button>
    </div>
  );
});

const Decision = memo(function Decision({ row, openOlder, toggle, threadId, you, slot }: { row: Row; openOlder: readonly Entry[]; toggle: (id: string) => void; threadId: string; you: string; slot?: number }) {
  const { t } = useI18n();
  const chips = row.older.length > 0 && (
    <span className="timeline-chips">
      {row.older.map((each) => {
        const stamp = entryStamp(each);
        const time = timeOf(stamp);
        const at = time && dayOf(stamp) === dayOf(entryStamp(row)) ? time : when(stamp, new Date());
        return (
          <button key={each.id} data-list-press={each.id} type="button" data-timeline-replaced aria-expanded={openOlder.includes(each)} onClick={() => toggle(each.id)} className="timeline-replaced hover:bg-raised-hover">
            <History size={13} aria-hidden="true" />
            <span>{at && <>{t("timeline.replaced", { when: at })} · </>}<s>{labelOf(each.picked)}</s></span>
            <ChevronRight size={14} aria-hidden="true" className="timeline-chevron" />
          </button>
        );
      })}
    </span>
  );
  return (
    <>
      <Pick entry={row} threadId={threadId} you={you} chips={chips} slot={slot} />
      {openOlder.map((each) => <div key={each.id} className="timeline-old"><Pick entry={each} threadId={threadId} you={you} replaced={[row, ...row.older].find((other) => other.id === each.replacedBy)} old /></div>)}
    </>
  );
});

function Pick({ entry, threadId: viewing, you, chips, replaced, old = false, slot }: { entry: Entry; threadId: string; you: string; chips?: ReactNode; replaced?: Entry; old?: boolean; slot?: number }) {
  const { t } = useI18n();
  // a room pick's own files load through the room that links them
  const threadId = entry.thread ?? viewing;
  const now = new Date();
  const stamp = entryStamp(entry);
  const at = when(stamp, now);
  const replacedAt = replaced && entryStamp(replaced) && when(entryStamp(replaced), now);
  const repeated = entry.tweaks.length === 1 && entry.actual?.who === "person" && [entry.actual.text, entry.actual.full].some((text) => text?.replace(/\s+/g, " ").trim() === entry.tweaks[0]!.said);
  const options = crossedOf(entry).map((each, n) => <Option key={n} label={each.label} picture={each.picture} threadId={threadId} />);
  // the pick sits among its options, second from the left, the way it was picked from a row
  options.splice(Math.min(1, options.length), 0, <Option key="won" label={labelOf(entry.picked)} picture={entry.picture} threadId={threadId} won />);
  return (
    <div className="timeline-detail" data-timeline-pick={entry.id} data-old={old || undefined} data-slot={slot}>
      <div className="timeline-left">
        <div className="timeline-label" data-label tabIndex={0}>
          <span className="timeline-key">{old ? labelOf(entry.picked) : entry.key}</span>
          {old ? replacedAt && <time>{t("timeline.replacedAt", { when: replacedAt })}</time> : at && <time>{at}</time>}
          {chips}
        </div>
        <div className="timeline-options" data-quoted={entry.picked === entry.said || undefined}>{options}</div>
      </div>
      <div className="timeline-notes">
        {entry.said !== undefined && <div className="timeline-note"><p className="timeline-said"><q>{entry.said}</q><span>{you}{at && ` · ${at}`}</span></p></div>}
        {entry.tweaks.length > 0 && !repeated && (
          <div className="timeline-note">
            <p className="timeline-section"><Pencil size={12} aria-hidden="true" />{t("timeline.tweaks")}</p>
            <ol className="timeline-tweaks">
              {entry.tweaks.map((tweak, n) => <li key={n}><span>{n + 1}</span><q>{tweak.said}</q><time>{dayOf(tweak.at) === dayOf(stamp) && timeOf(tweak.at) ? timeOf(tweak.at) : when(stampOf(tweak.at), now)}</time></li>)}
            </ol>
          </div>
        )}
        {entry.files.length > 0 && (
          <div className="timeline-note">
            <p className="timeline-section"><Paperclip size={12} aria-hidden="true" />{t("timeline.screenshots", { when: at })}</p>
            <div className="timeline-shots">{entry.files.map((path) => <span key={path} className="timeline-pic"><Img path={path} threadId={threadId} viewable /></span>)}</div>
          </div>
        )}
      </div>
      {(entry.expect || entry.actual) && <PickResult expect={entry.expect} result={entry.actual} you={you} />}
    </div>
  );
}

function Option({ label, picture, threadId, won = false }: { label: string; picture?: Picture; threadId: string; won?: boolean }) {
  const redraw = useContext(Redraw);
  const [failed, setFailed] = useState(false);
  useEffect(() => { if (failed) redraw(); }, [failed, redraw]);
  const shown = picture && !failed;
  return (
    <div className="timeline-option" data-won={won || undefined} data-timeline-out={won ? undefined : ""}>
      {shown
        ? <span className="timeline-pic"><Img path={picture.path} threadId={threadId} onFail={() => setFailed(true)} viewable /></span>
        : <span className="timeline-pic" data-text>{won ? <span className="timeline-words">{label}</span> : <s>{label}</s>}</span>}
      {shown && <span className="timeline-caption">{won ? label : <s>{label}</s>}</span>}
    </div>
  );
}

// Inside a button, a picture is opened by the viewer; the row's own thumb sits in one already.
function Img({ path, threadId, onFail, viewable = false }: { path: string; threadId: string; onFail?: () => void; viewable?: boolean }) {
  const { t } = useI18n();
  const view = useContext(ViewPicture);
  const [loaded, setLoaded] = useState(false);
  const img = <img src={pictureSrc(threadId, path)} alt="" loading="lazy" decoding="async" data-loaded={loaded || undefined} onLoad={() => setLoaded(true)} onError={onFail} />;
  return viewable
    ? <button type="button" className="timeline-open" data-path={path} aria-label={t("viewer.open", { name: showName(path) })} onClick={(event) => view(path, threadId, event.currentTarget)}>{img}</button>
    : img;
}
