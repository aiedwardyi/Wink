import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Bot, CodeXml, FileText, Folder, Globe, History, Image as ImageIcon, Images, MonitorCheck, Plus, TerminalSquare, X, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import { MENU_ITEM_HOVER } from "@/lib/menu-style";
import { EASE_STANDARD, MOTION_MODERATE_MS } from "@/lib/motion";
import { hapticTick, reducedMotion, SWIPE_MOTION_MS, SWIPE_SPRING } from "@/lib/phone-swipe";
import { closeAllTabs, closeOtherTabs, moveTab, type PaneEntry, type PaneTool } from "@/lib/show-pane";
import { LIFT_SCALE, LONG_PRESS_MS, LONG_PRESS_SLOP, soften } from "@/lib/use-touch-drag";
import { ContextActionMenu, isTouchPrimary, MENU_CLASS, menuKeyDown } from "./MessageMenu";
import { shortcutLabel } from "@/lib/shortcuts";
import { useBackLayer } from "@/lib/use-back-layer";

export const FILE_ICON = { image: ImageIcon, pdf: FileText, page: Globe, text: FileText, folder: Folder };
export const TOOL_ICON: Record<PaneTool, LucideIcon> = { workers: Bot, media: Images, check: MonitorCheck, map: CodeXml, folders: Folder, timeline: History, terminal: TerminalSquare };
export const TOOL_LABEL = { workers: "show.workers", media: "show.media", check: "show.check", map: "show.map", folders: "show.folders", timeline: "show.timeline", terminal: "terminal.title" } as const;
const ROW = "flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink";
const LIFT_SHADOW = "0 8px 24px rgb(0 0 0 / .35)";

/** off: why the tool has nothing yet; open: its tab is already up, so the + menu cannot add another. */
export interface ToolRow { tool: PaneTool; off?: string; open?: boolean }
export interface TabView { key: string; entry: PaneEntry; name: string; icon: LucideIcon }

function ToolRows({ rows, onPick }: { rows: readonly ToolRow[]; onPick: (tool: PaneTool) => void }) {
  const { t } = useI18n();
  return (
    <>
      {rows.map(({ tool, off, open }) => {
        const Icon = TOOL_ICON[tool];
        const dim = Boolean(off) || open;
        return (
          <button key={tool} type="button" role="menuitem" data-pane-tool={tool} data-list-press={tool} aria-disabled={dim || undefined} title={off} onClick={() => { if (!dim) onPick(tool); }} className={cn(ROW, dim ? "cursor-default opacity-45" : MENU_ITEM_HOVER)}>
            <Icon size={16} aria-hidden className="shrink-0 text-ink-secondary" />
            <span className="flex-1">{t(TOOL_LABEL[tool])}</span>
            <kbd className="pl-6 font-sans text-[12px] text-ink-secondary pointer-coarse:hidden">{tool === "terminal" ? `${window.ogb?.platform === "darwin" ? "⌘" : "Ctrl+"}\`` : shortcutLabel(tool)}</kbd>
          </button>
        );
      })}
    </>
  );
}

/** The "+" after the tabs: the tool list as a menu. */
export function PaneToolMenu({ rows, onPick }: { rows: readonly ToolRow[]; onPick: (tool: PaneTool) => void }) {
  const { t } = useI18n();
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = menu.current;
    if (!at || !box) return;
    const over = box.getBoundingClientRect().right - (window.innerWidth - 8);
    if (over > 0) box.style.left = `${at.left - over}px`;
    // Below space can run out on a short window: open above the opener, clamped on screen.
    const below = box.getBoundingClientRect().bottom - (window.innerHeight - 8);
    if (below > 0) {
      const openerTop = opener.current?.getBoundingClientRect().top ?? at.top;
      box.style.top = `${Math.max(8, openerTop - box.getBoundingClientRect().height - 6)}px`;
    }
    box.querySelector<HTMLElement>("button:not([aria-disabled])")?.focus();
  }, [at]);
  useBackLayer(Boolean(at), () => {
    setAt(null);
    opener.current?.focus();
  });
  useEffect(() => {
    if (!at) return;
    const away = (event: globalThis.PointerEvent) => {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !opener.current?.contains(target)) setAt(null);
    };
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setAt(null);
      opener.current?.focus();
    };
    const shut = () => setAt(null);
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("resize", shut);
    window.addEventListener("blur", shut);
    return () => {
      window.removeEventListener("pointerdown", away, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", shut);
      window.removeEventListener("blur", shut);
    };
  }, [at]);
  return (
    <>
      <button ref={opener} type="button" className="verify-watch-icon" data-pane-add aria-haspopup="menu" aria-expanded={at ? true : undefined} aria-label={t("show.addTool")} title={t("show.addTool")} onClick={() => {
        const box = opener.current?.getBoundingClientRect();
        setAt(at || !box ? null : { left: box.left, top: box.bottom + 6 });
      }}>
        <Plus size={18} />
      </button>
      {at && createPortal(
        <div ref={menu} role="menu" data-pane-tools-menu className={cn(MENU_CLASS, "z-[60] w-56")} style={{ left: at.left, top: at.top }} onKeyDown={(event) => menuKeyDown(menu, event)}>
          <ToolRows rows={rows} onPick={(tool) => { setAt(null); onPick(tool); }} />
        </div>,
        document.body,
      )}
    </>
  );
}

/** A pane with no tab open: the same list, in the pane. */
export function PaneToolList({ rows, onPick }: { rows: readonly ToolRow[]; onPick: (tool: PaneTool) => void }) {
  const { t } = useI18n();
  const list = useRef<HTMLDivElement>(null);
  return (
    <div className="show-pane-tools" data-pane-tools>
      <p>{t("show.addTool")}</p>
      <div ref={list} role="menu" aria-label={t("show.addTool")} className={cn(MENU_CLASS, "static z-auto w-56 animate-none shadow-none")} onKeyDown={(event) => menuKeyDown(list, event)}>
        <ToolRows rows={rows} onPick={onPick} />
      </div>
    </div>
  );
}

interface Drag { key: string; id: number; x0: number; y0: number; hold?: ReturnType<typeof setTimeout>; at: number; from: number; to: number; els: HTMLElement[]; starts: number[]; sizes: number[]; gap: number; view: [number, number]; start: number; ghost?: HTMLElement }
interface Landing { key: string; at: Map<string, number>; look: { scale: string; boxShadow: string; backgroundColor: string; color: string } }

/** Up and Down walk the rail's tabs, Home and End jump to its ends; Enter opens one, so walking past a tab never loads it. */
export function railKeyDown(event: KeyboardEvent<HTMLElement>, horizontal = false) {
  const step = event.key === (horizontal ? "ArrowLeft" : "ArrowUp") ? -1 : event.key === (horizontal ? "ArrowRight" : "ArrowDown") ? 1 : 0;
  if ((!step && event.key !== "Home" && event.key !== "End") || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'));
  const at = items.findIndex((item) => item === event.target);
  if (at < 0) return;
  event.preventDefault();
  items[event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (at + step + items.length) % items.length]!.focus();
}

/** The open tabs, across the phone's strip or down the desktop rail. A pressed tab follows the pointer from the first pixel; past 4 px it lifts (a copy, so the row's scroll clip never cuts its shadow) and its neighbors slide aside to open its spot. A finger lifts it by holding still instead, so a swipe still scrolls the row. */
export function PaneTabs({ row, threadId, tabs, active, rail = false, onOpen, onClose, onCloseOthers, onCloseAll, onSay }: { row: RefObject<HTMLDivElement | null>; threadId: string; tabs: readonly TabView[]; active: string | null; rail?: boolean; onOpen: (entry: PaneEntry) => void; onClose: (tab: TabView, index: number) => void; onCloseOthers?: (tab: TabView) => void; onCloseAll?: () => void; onSay: (said: string) => void }) {
  const { t } = useI18n();
  const [menu, setMenu] = useState<{ threadId: string; key: string; x: number; y: number; opener: HTMLElement } | null>(null);
  const activeMenu = menu?.threadId === threadId ? menu : null;
  const closeMenu = useCallback(() => setMenu(null), []);
  const drag = useRef<Drag | null>(null);
  const settle = useRef<Landing | null>(null);
  const held = useRef(false);
  const escape = useRef<(event: globalThis.KeyboardEvent) => void>(undefined);
  const order = tabs.map((tab) => tab.key).join("\n");
  const spring = () => ({ duration: reducedMotion() ? 0 : SWIPE_MOTION_MS, easing: SWIPE_SPRING });
  const along = (point: { clientX: number; clientY: number }) => rail ? point.clientY : point.clientX;
  const near = (box: DOMRect) => rail ? box.top : box.left;
  const by = (px: number) => rail ? `0 ${px}px` : `${px}px 0`;

  // Every tab glides from where it was drawn to its place, and the dropped one comes down from its lift.
  const land = ({ key, at, look }: Landing) => {
    for (const el of row.current?.querySelectorAll<HTMLElement>("[data-pane-tab]") ?? []) {
      const start = near(el.getBoundingClientRect());
      const shift = (at.get(el.dataset.paneTab!) ?? start) - start;
      const translate = [by(shift), "0 0"];
      if (el.dataset.paneTab !== key) {
        if (shift) el.animate({ translate }, spring());
        continue;
      }
      const rest = getComputedStyle(el);
      el.animate({ translate, scale: [look.scale, "1"], boxShadow: [look.boxShadow, rest.boxShadow], backgroundColor: [look.backgroundColor, rest.backgroundColor], color: [look.color, rest.color], zIndex: ["1", "1"] }, spring());
    }
  };

  useLayoutEffect(() => {
    const done = settle.current;
    settle.current = null;
    if (done) land(done);
  }, [order]);
  // A chat switch or the pane shutting mid-drag takes the lifted copy down with it.
  useLayoutEffect(() => () => finish(false), [threadId]);
  // Capture Escape so it closes only the tab menu and never lets ShowPane close the pane.
  useEffect(() => {
    if (!activeMenu) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setMenu(null);
      activeMenu.opener.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [activeMenu]);
  // Only a touchmove can keep a held tab's finger from scrolling the row, and only from a listener already there when the touch began.
  useEffect(() => {
    const el = row.current;
    if (!el) return;
    const hold = (event: TouchEvent) => {
      if (!drag.current?.ghost) return;
      if (event.cancelable) event.preventDefault();
      event.stopPropagation();
    };
    el.addEventListener("touchmove", hold, { passive: false });
    return () => el.removeEventListener("touchmove", hold);
  }, [row]);

  const finish = (commit: boolean) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    clearTimeout(d.hold);
    const el = d.els[d.from]!;
    if (!d.ghost) {
      el.style.translate = "";
      if (d.at) el.animate({ translate: [by(d.at), "0 0"] }, spring());
      return;
    }
    const lifted = getComputedStyle(d.ghost);
    const landing: Landing = { key: d.key, at: new Map(d.els.map((tab) => [tab.dataset.paneTab!, near(tab.getBoundingClientRect())])), look: { scale: lifted.scale, boxShadow: lifted.boxShadow, backgroundColor: lifted.backgroundColor, color: lifted.color } };
    landing.at.set(d.key, d.start + d.at);
    d.ghost.remove();
    for (const tab of d.els) Object.assign(tab.style, { translate: "", transition: "" });
    delete el.dataset.slot;
    delete document.documentElement.dataset.paneDragging;
    if (escape.current) window.removeEventListener("keydown", escape.current, true);
    if (!commit || d.to === d.from) {
      land(landing);
      // Touch has no right click, so a tab held and let go in place opens its menu.
      if (commit && !rail && isTouchPrimary() && Math.abs(d.at) < 4) {
        held.current = true;
        const box = el.getBoundingClientRect();
        setMenu({ threadId, key: d.key, x: box.left, y: box.bottom + 6, opener: el.querySelector<HTMLElement>('[role="tab"]') ?? el });
      }
      return;
    }
    settle.current = landing;
    moveTab(threadId, d.key, d.els.filter((_, i) => i !== d.from)[d.to]?.dataset.paneTab ?? null);
    onSay(t("show.tabMoved", { name: tabs[d.from]!.name, position: d.to + 1, count: tabs.length }));
  };

  const lift = (d: Drag) => {
    const el = d.els[d.from]!;
    el.style.translate = "";
    const box = el.getBoundingClientRect();
    const rest = getComputedStyle(el);
    const from = { boxShadow: rest.boxShadow, backgroundColor: rest.backgroundColor, color: rest.color };
    const ghost = el.cloneNode(true) as HTMLElement;
    ghost.removeAttribute("data-pane-tab");
    ghost.setAttribute("aria-hidden", "true");
    ghost.setAttribute("inert", "");
    ghost.dataset.ghost = "";
    Object.assign(ghost.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, translate: by(d.at) });
    // The label and its icon keep the press dip of the tab they copy, so neither the lift nor the drop resizes them.
    for (const part of ['[role="tab"]', '[role="tab"] > svg']) ghost.querySelector<HTMLElement>(part)!.style.scale = getComputedStyle(el.querySelector(part)!).scale;
    document.body.append(ghost);
    const up = getComputedStyle(ghost);
    ghost.animate({ scale: ["1", String(LIFT_SCALE)], boxShadow: [from.boxShadow, LIFT_SHADOW], backgroundColor: [from.backgroundColor, up.backgroundColor], color: [from.color, up.color] }, { duration: reducedMotion() ? 0 : MOTION_MODERATE_MS, easing: EASE_STANDARD });
    d.ghost = ghost;
    d.start = near(box);
    el.dataset.slot = "";
    for (const tab of d.els) if (tab !== el) tab.style.transition = reducedMotion() ? "none" : `translate ${SWIPE_MOTION_MS}ms ${SWIPE_SPRING}`;
    document.documentElement.dataset.paneDragging = "";
    escape.current = (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      finish(false);
    };
    window.addEventListener("keydown", escape.current, true);
  };

  const down = (tab: TabView) => (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !row.current || (event.target as HTMLElement).closest("[data-tab-close]")) return;
    // A second finger puts the held tab back instead of orphaning its ghost.
    if (drag.current) return finish(false);
    const els = Array.from(row.current.querySelectorAll<HTMLElement>("[data-pane-tab]"));
    const from = els.findIndex((el) => el.dataset.paneTab === tab.key);
    const { scrollLeft, scrollTop, clientWidth, clientHeight } = row.current;
    const starts = els.map((el) => rail ? el.offsetTop : el.offsetLeft);
    const sizes = els.map((el) => rail ? el.offsetHeight : el.offsetWidth);
    const scrolled = rail ? scrollTop : scrollLeft;
    // Tabs stand apart, so a neighbor makes way by the tab and the space after it.
    const gap = els.length > 1 ? starts[1]! - starts[0]! - sizes[0]! : 0;
    const d: Drag = { key: tab.key, id: event.pointerId, x0: event.clientX, y0: event.clientY, at: 0, from, to: from, els, starts, sizes, gap, view: [scrolled, scrolled + (rail ? clientHeight : clientWidth)], start: 0 };
    drag.current = d;
    if (event.pointerType === "touch") d.hold = setTimeout(() => {
      d.hold = undefined;
      lift(d);
      hapticTick();
    }, LONG_PRESS_MS);
  };

  const move = (event: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || event.pointerId !== d.id) return;
    if (d.hold) {
      if (Math.hypot(event.clientX - d.x0, event.clientY - d.y0) > LONG_PRESS_SLOP) finish(false);
      return;
    }
    const last = d.els.length - 1;
    const w = d.sizes[d.from]!;
    const home = d.starts[d.from]!;
    const moved = along(event) - (rail ? d.y0 : d.x0);
    // A row that scrolls ends where it is cut off, not where its hidden tabs end.
    d.at = soften(moved, [Math.max(d.starts[0]!, d.view[0]) - home - 8, Math.min(d.starts[last]! + d.sizes[last]!, d.view[1]) - w - home + 8]);
    if (!d.ghost) {
      if (Math.abs(moved) < 4) {
        d.els[d.from]!.style.translate = by(d.at);
        return;
      }
      event.currentTarget.setPointerCapture(event.pointerId);
      lift(d);
    }
    d.ghost!.style.translate = by(d.at);
    // A neighbor gives way once the tab's leading edge passes its middle, not once the tab covers it.
    const lead = home + d.at;
    const to = d.starts.filter((start, i) => i !== d.from && (i < d.from ? lead : lead + w) > start + d.sizes[i]! / 2).length;
    if (to === d.to) return;
    d.to = to;
    const step = w + d.gap;
    d.els.forEach((el, i) => {
      const shift = d.from < to && i > d.from && i <= to ? -step : to < d.from && i >= to && i < d.from ? step : 0;
      if (i !== d.from) el.style.translate = shift ? by(shift) : "";
    });
  };

  const nudge = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      if (isTouchPrimary()) return;
      event.preventDefault();
      const box = event.currentTarget.getBoundingClientRect();
      setMenu({ threadId, key: tabs[index]!.key, x: box.left + box.width / 2, y: box.top + box.height / 2, opener: event.currentTarget });
      return;
    }
    const step = event.key === (rail ? "ArrowUp" : "ArrowLeft") ? -1 : event.key === (rail ? "ArrowDown" : "ArrowRight") ? 1 : 0;
    if (!event.altKey || !event.shiftKey || !step) return;
    event.preventDefault();
    const at = index + step;
    const tab = tabs[index]!;
    if (at < 0 || at >= tabs.length) return;
    moveTab(threadId, tab.key, tabs.filter((_, i) => i !== index)[at]?.key ?? null);
    onSay(t("show.tabMoved", { name: tab.name, position: at + 1, count: tabs.length }));
  };

  const menuIndex = activeMenu ? tabs.findIndex((tab) => tab.key === activeMenu.key) : -1;
  const menuTab = menuIndex >= 0 ? tabs[menuIndex] : undefined;

  return (
    <>
      {tabs.map((tab, index) => {
        const Icon = tab.icon;
        const on = tab.key === active;
        return (
          <div key={tab.key} data-pane-tab={tab.key} data-list-press={tab.key} data-selected={on || undefined} className={rail ? "pane-rail-item" : "show-pane-tab"} onPointerDown={down(tab)} onPointerMove={move} onPointerUp={() => finish(true)} onTouchEnd={(event) => { if (held.current) event.preventDefault(); held.current = false; }} onPointerCancel={() => finish(false)} onPointerLeave={() => { if (!drag.current?.ghost) finish(false); }} onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }} onAuxClick={(event) => { if (event.button !== 1) return; event.preventDefault(); event.stopPropagation(); setMenu(null); onClose(tab, index); }} onContextMenu={(event) => { if (isTouchPrimary() || drag.current?.ghost) return; event.preventDefault(); event.stopPropagation(); const opener = event.currentTarget.querySelector<HTMLElement>('[role="tab"]') ?? event.currentTarget; setMenu({ threadId, key: tab.key, x: event.clientX, y: event.clientY, opener }); }}>
            <button type="button" role="tab" data-list-press={tab.key} aria-selected={on} title={rail || typeof tab.entry === "string" ? tab.name : tab.entry.path} data-tip-key={typeof tab.entry === "string" ? shortcutLabel(tab.entry) : undefined} onClick={() => onOpen(tab.entry)} onKeyDown={(event) => nudge(event, index)}>
              <Icon size={rail ? 17 : 13} aria-hidden className="shrink-0" />
              <span className={rail ? "sr-only" : undefined}>{tab.name}</span>
            </button>
            <button type="button" data-tab-close data-list-press={tab.key} className="show-pane-tab-close" aria-label={t("show.closeTab", { name: tab.name })} title={t("show.closeTab", { name: tab.name })} onClick={() => onClose(tab, index)}><X size={rail ? 10 : 12} /></button>
          </div>
        );
      })}
      {activeMenu && menuTab && (
        <ContextActionMenu
          key={`${activeMenu.key}:${activeMenu.x}:${activeMenu.y}`}
          x={activeMenu.x}
          y={activeMenu.y}
          opener={activeMenu.opener}
          anchor={rail ? ".pane-rail" : ".show-pane-tabs"}
          label={menuTab.name}
          items={[
            { id: "close", label: t("show.close"), onSelect: () => onClose(menuTab, menuIndex) },
            { id: "close-others", label: t("show.closeOthers"), onSelect: () => (onCloseOthers ? onCloseOthers(menuTab) : closeOtherTabs(threadId, menuTab.key)) },
            { id: "close-all", label: t("show.closeAll"), onSelect: () => (onCloseAll ? onCloseAll() : closeAllTabs(threadId)) },
          ]}
          onClose={closeMenu}
        />
      )}
    </>
  );
}
