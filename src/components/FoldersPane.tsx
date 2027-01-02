import { Fragment, memo, startTransition, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type KeyboardEvent, type MouseEvent, type RefObject } from "react";
import { createPortal, flushSync } from "react-dom";
import { ArrowLeft, ArrowUp, BriefcaseBusiness, Check, ChevronDown, ChevronRight, ChevronUp, FolderInput, Inbox, MessageSquarePlus, MoreHorizontal, Pencil, Pin, Plus, Search, Trash2, X } from "lucide-react";
import type { FolderEntry, FolderListing, FolderNews, FolderSearch } from "../../shared/folders-pane";
import { dateText, fileSrc, folderNewsSrc, joinPath, listFolder, nameOf, parentOf, pathText, searchFolder, sizeText, sorted, takeDrop, within, type Sort } from "@/lib/folders-pane";
import { addFolderFile, endRow, ROW_TYPE, startRow } from "@/lib/folder-row-drop";
import { isImeKey } from "@/lib/composer-enter";
import { useFolderNews } from "@/lib/file-state";
import { closePane } from "@/lib/verify-watch";
import { useI18n } from "@/lib/i18n";
import { keepUnchanged } from "@/lib/keep-unchanged";
import { fresh, Kept, keptPane, stale, type Answer } from "@/lib/kept";
import { MENU_ITEM_HOVER } from "@/lib/menu-style";
import { openProjectFile } from "@/lib/open-file";
import { ServerError } from "@/lib/server-error-text";
import type { KeptTab } from "@/lib/show-pane";
import { useBackLayer } from "@/lib/use-back-layer";
import { useListMenuDismiss } from "@/lib/use-hold-menu";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { useWhenHere } from "@/lib/use-when-back";
import { useConnected } from "@/state/store";
import { BinDialog, CopySheet, EditDialog, EntryIcon, type Done, type Drop, type Edit, type Problem } from "./FoldersDialogs";
import { holdToOpen, MENU_CLASS, menuKeyDown } from "./MessageMenu";
import "./FoldersPane.css";

const MENU_ROW = `flex h-[34px] w-full items-center gap-3 px-3 text-left text-[13px] text-ink ${MENU_ITEM_HOVER}`;

interface Row { entry: FolderEntry; path: string; level: number; hint?: string }
interface Menu { path: string; x: number; y: number; above: number; end: boolean }
interface Over { to: string; incoming: boolean; move: boolean }

interface RowActs {
  hover(event: DragEvent<HTMLElement>, to: string): void;
  dropOn(event: DragEvent<HTMLElement>, to: string): void;
  toggle(path: string): void;
  open(row: Row, press: MouseEvent<HTMLElement>): void;
  drag(event: DragEvent<HTMLElement>, row: Row): void;
  dragEnd(): void;
  add(row: Row): void;
  menu(menu: Menu): void;
}

const FolderRow = memo(function FolderRow({ entry, path, level, hint, botName, phone, expanded, chosen, marked, target, act }: Row & { botName: string; phone: boolean; expanded: boolean; chosen: boolean; marked: boolean; target: boolean; act: RefObject<RowActs> }) {
  const { t, locale } = useI18n();
  const row: Row = { entry, path, level, hint };
  const openMenu = (x: number, y: number, above: number, end: boolean) => act.current.menu({ path, x, y, above, end });
  return (
    <div
      role="listitem"
      className="folders-entry"
      data-path={path}
      data-result={hint !== undefined || undefined}
      data-chosen={chosen || undefined}
      data-mark={marked || undefined}
      data-target={target || undefined}
      style={{ "--level": level } as CSSProperties}
      onContextMenu={(event) => {
        event.preventDefault();
        openMenu(event.clientX, event.clientY, event.clientY, false);
      }}
      {...(entry.dir && !phone ? {
        onDragOver: (event: DragEvent<HTMLElement>) => act.current.hover(event, path),
        onDrop: (event: DragEvent<HTMLElement>) => act.current.dropOn(event, path),
      } : {})}
      {...holdToOpen((x, y) => openMenu(x, y, y, false))}
    >
      <div className="folders-group">
        {entry.dir && hint === undefined
          ? <button type="button" className="folders-expander" aria-expanded={expanded} aria-label={t("folders.toggle", { name: entry.name })} onClick={() => act.current.toggle(path)}>{expanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}</button>
          : <span className="folders-expander" />}
        <button
          type="button"
          className="folders-name"
          draggable={!phone}
          title={pathText(botName, path)}
          aria-label={hint === undefined ? entry.name : `${entry.name} ${hint}`}
          onClick={(event) => act.current.open(row, event)}
          onDragStart={(event) => act.current.drag(event, row)}
          onDragEnd={() => act.current.dragEnd()}
        >
          <EntryIcon name={entry.name} dir={entry.dir} open={expanded} />
          <span className="folders-clip">
            {entry.name}
            {hint !== undefined && <span className="folders-hint folders-clip">{hint}</span>}
          </span>
        </button>
      </div>
      <span className="folders-date">{dateText(entry.modified, locale)}</span>
      <span className="folders-size">{entry.dir ? "" : sizeText(entry.size)}</span>
      {phone && !entry.dir && (
        <button
          type="button"
          className="folders-action folders-add"
          title={t("folders.addToChat")}
          aria-label={t("folders.addToChat") + " · " + entry.name}
          onClick={() => act.current.add(row)}
        >
          <MessageSquarePlus size={17} aria-hidden="true" />
        </button>
      )}
      <button
        type="button"
        className="folders-action folders-more"
        aria-haspopup="menu"
        aria-expanded={marked}
        title={t("folders.more")}
        aria-label={t("folders.optionsFor", { name: entry.name })}
        onClick={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          openMenu(box.right, box.bottom + 3, box.top - 3, true);
        }}
      >
        <MoreHorizontal size={17} aria-hidden="true" />
      </button>
    </div>
  );
});

/** Draws a change with the first row in view, or the next one left, where it was. */
function keepRow(tree: HTMLElement | null, draw: () => void) {
  const rows = tree?.scrollTop ? [...tree.querySelectorAll<HTMLElement>(".folders-entry")] : [];
  const first = rows.findIndex((row) => row.offsetTop + row.offsetHeight > rows[0]!.offsetTop + tree!.scrollTop);
  const at = rows.slice(Math.max(first, 0)).map((row) => [row, row.offsetTop - tree!.scrollTop] as const);
  flushSync(draw);
  const left = at.find(([row]) => row.isConnected);
  if (left) tree!.scrollTop = left[0].offsetTop - left[1];
}

/** Takes one press of Back while it is drawn. */
function BackStep({ close }: { close: () => void }) {
  useBackLayer(true, close);
  return null;
}

/** More than the tallest pane shows: a longer folder answers a press first and draws its other rows after that paint. */
const FIRST_ROWS = 60;

interface Meta { pin: string | null; bin: number }
/** null: a folder that could not be read. */
interface Shown { lists: Record<string, Answer<FolderListing> | null>; meta: Meta }
const NO_META: Meta = { pin: null, bin: 0 };

// What each project's folders last listed: a reopened pane shows it while the folder is read again.
const lastShown = new Kept<{ lists: Record<string, FolderListing>; meta: Meta }>();

export const FoldersPane = keptPane(function FoldersPane({ botId, botName, threadId, project, maximized, active, kept, binSlot }: { botId: string; botName: string; threadId?: string; project?: string | null; maximized?: boolean; active: boolean; kept?: KeptTab; binSlot: HTMLElement | null }) {
  const { t } = useI18n();
  const phone = useIsPhone();
  const place = `${botId}\0${project ?? ""}`;
  const [{ lists, meta }, setShown] = useState<Shown>(() => {
    const last = lastShown.get(place)?.shown;
    return { lists: Object.fromEntries(Object.entries(last?.lists ?? {}).map(([path, shown]) => [path, { shown }])), meta: last?.meta ?? NO_META };
  });
  useEffect(() => {
    lastShown.set(place, { lists: Object.fromEntries(Object.entries(lists).flatMap(([path, list]) => (list ? [[path, list.shown]] : []))), meta });
  }, [place, lists, meta]);
  const [folder, setFolder] = useState("");
  const [trail, setTrail] = useState<string[]>([]);
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const [sort, setSort] = useState<Sort>({ key: "name", dir: 1 });
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<{ words: string; hits: Answer<FolderSearch> | null } | null>(null);
  const [searches, setSearches] = useState(0);
  const [chosen, setChosen] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ key: Done | Problem; ok: boolean } | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [drop, setDrop] = useState<Drop | null>(null);
  const [binOpen, setBinOpen] = useState(false);
  const [over, setOver] = useState<Over | null>(null);
  const [dragged, setDragged] = useState<Row | null>(null);
  const [pointer, setPointer] = useState<{ x: number; y: number } | null>(null);
  const reveal = useRef<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const blank = useRef<HTMLCanvasElement | null>(null);
  const asked = useRef(new Map<string, object>());
  /** Changed while it was being read. */
  const behind = useRef(new Set<string>());
  const pressed = useRef<{ path: string; at: number; x: number; y: number } | null>(null);
  const seek = useRef(() => {});
  const words = query.trim();
  const searching = words !== "";
  const [painted, setPainted] = useState({ sort, searching: true });
  const long = (lists[folder]?.shown.entries.length ?? 0) > FIRST_ROWS;
  const order = long ? painted.sort : sort;
  const firstRows = long && painted.searching && !searching && !treeRef.current?.scrollTop;
  useEffect(() => {
    if (painted.sort === sort && painted.searching === searching) return;
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => startTransition(() => setPainted({ sort, searching }))); });
    return () => cancelAnimationFrame(frame);
  }, [painted, sort, searching]);
  // A hit belongs to the words that found it.
  const searched = found?.words === words ? found : null;

  /** `quiet`: news of a change, so what is shown stays usable meanwhile. */
  const load = useCallback(async (path: string, quiet = false) => {
    const ask = {};
    asked.current.set(path, ask);
    behind.current.delete(path);
    const change = (to: (all: Shown) => Shown) => { if (asked.current.get(path) === ask) quiet ? keepRow(treeRef.current, () => setShown(to)) : setShown(to); };
    if (!quiet) change((all) => (all.lists[path]?.confirmed ? { ...all, lists: { ...all.lists, [path]: stale(all.lists[path]) } } : all));
    try {
      const listing = await listFolder(botId, path);
      change((all) => {
        const previous = new Map(all.lists[path]?.shown.entries.map(entry => [entry.name, entry]));
        const entries = listing.entries.map(entry => keepUnchanged(previous.get(entry.name), entry));
        return { lists: { ...all.lists, [path]: fresh({ ...listing, entries }) }, meta: { pin: listing.pin, bin: listing.bin } };
      });
    } catch (error) {
      const refused = error instanceof ServerError && error.status !== undefined && error.status < 500;
      change((all) => {
        const { lists, meta } = all;
        // A read that only failed says nothing about the folder: its rows stay, unconfirmed.
        if (!refused && lists[path]) return all;
        const left = Object.fromEntries(Object.entries(lists).filter(([at]) => !within(path, at)));
        return { lists: { ...left, [path]: null }, meta: Object.values(left).some((list) => list?.confirmed) ? meta : NO_META };
      });
      throw error;
    } finally {
      if (asked.current.get(path) === ask) {
        asked.current.delete(path);
        if (behind.current.has(path)) load(path, true).catch(() => {});
      }
    }
  }, [botId]);

  useEffect(() => () => { asked.current = new Map(); }, []);
  useEffect(() => {
    if (active) load(folder).catch(() => {});
  }, [active, folder, load]);
  const readOpened = useEffectEvent(() => { for (const path of opened) if (path !== folder) load(path).catch(() => {}); });
  useEffect(() => { if (active) readOpened(); }, [active]);

  useEffect(() => {
    if (!active || !words) return;
    const stop = new AbortController();
    setFound((last) => last?.words === words ? { words, hits: last.hits && stale(last.hits) } : null);
    let asks = 0;
    seek.current = () => {
      if (asks++) return;
      searchFolder(botId, words, stop.signal).then(fresh, () => null).then((hits) => {
        if (stop.signal.aborted) return;
        keepRow(treeRef.current, () => setFound((last) => ({ words, hits: hits ?? (last?.hits?.confirmed ? last.hits : null) })));
        const late = asks > 1;
        asks = 0;
        if (late) seek.current();
      });
    };
    seek.current();
    return () => stop.abort();
  }, [active, botId, words, searches]);

  const away = useRef(false);
  useEffect(() => {
    if (!active) return;
    const left = () => { away.current = true; };
    window.addEventListener("blur", left);
    document.addEventListener("visibilitychange", left);
    return () => {
      window.removeEventListener("blur", left);
      document.removeEventListener("visibilitychange", left);
    };
  }, [active]);
  useWhenHere(useConnected(), active, () => {
    for (const path of new Set([folder, ...opened])) {
      const confirmed = !!lists[path]?.confirmed;
      if ((!confirmed || away.current) && !asked.current.has(path)) load(path, confirmed).catch(() => {});
    }
    if (searched?.hits === null) setSearches((count) => count + 1);
    else if (searching && away.current) seek.current();
    away.current = false;
  });

  useFolderNews(active ? folderNewsSrc(botId) : null, (news: FolderNews | null) => {
    if (searching && (!news || news.folders.length)) seek.current();
    const shown = new Set([folder, ...opened]);
    const changed = news?.rows.filter((row) => shown.has(row.folder)) ?? [];
    if (changed.length) keepRow(treeRef.current, () => setShown((all) => ({ ...all, lists: changed.reduce((lists, { folder, entry }) => {
      const list = lists[folder];
      const put = (listing: FolderListing) => ({ ...listing, entries: listing.entries.map((old) => (old.name === entry.name ? entry : old)) });
      return list ? { ...lists, [folder]: { shown: put(list.shown), ...(list.confirmed && { confirmed: put(list.confirmed) }) } } : lists;
    }, all.lists) })));
    for (const path of news ? [...news.folders, ...changed.map((row) => row.folder).filter((path) => asked.current.has(path))] : shown) {
      if (!shown.has(path)) continue;
      if (asked.current.has(path)) behind.current.add(path);
      else load(path, true).catch(() => {});
    }
  });

  const rows = useMemo(() => {
    if (searching) return searched?.hits ? sorted(searched.hits.shown.results, order).map((entry): Row => ({ entry, path: entry.path, level: 0, hint: pathText(botName, parentOf(entry.path)) })) : [];
    const out: Row[] = [];
    const walk = (path: string, level: number) => {
      for (const entry of sorted(lists[path]?.shown.entries ?? [], order)) {
        const at = joinPath(path, entry.name);
        out.push({ entry, path: at, level });
        if (entry.dir && opened.has(at)) walk(at, level + 1);
      }
    };
    walk(folder, 0);
    return out;
  }, [botName, folder, lists, opened, searched, searching, order]);

  // A row that was just copied, moved, renamed or restored comes into view with focus.
  useEffect(() => {
    const path = reveal.current;
    const row = path === null ? undefined : [...treeRef.current?.querySelectorAll<HTMLElement>("[data-path]") ?? []].find((entry) => entry.dataset.path === path);
    if (!row) return;
    reveal.current = null;
    row.scrollIntoView?.({ block: "nearest" });
    row.querySelector<HTMLElement>(".folders-name")?.focus({ preventScroll: true });
  });

  useLayoutEffect(() => {
    const panel = menuRef.current;
    if (!menu || !panel) return;
    const { width, height } = panel.getBoundingClientRect();
    panel.style.left = `${Math.max(5, Math.min(menu.end ? menu.x - width : menu.x, innerWidth - width - 6))}px`;
    panel.style.top = `${menu.y + height < innerHeight - 5 ? menu.y : Math.max(5, menu.above - height)}px`;
    panel.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  }, [menu]);

  const closeMenu = useCallback(() => setMenu(null), []);
  useListMenuDismiss(".folders-menu", ".folders-tree", menu === null, closeMenu);
  // At rest the pane stays under dialogs; while files are dragged over the window it rises over the chat's drop cover, so a drop here lands here.
  useEffect(() => {
    const pane = treeRef.current?.closest<HTMLElement>(".show-pane");
    if (!active || phone || !pane) return;
    let timer = 0;
    const settle = () => {
      window.clearTimeout(timer);
      pane.removeAttribute("data-file-drag");
    };
    const lift = (event: globalThis.DragEvent) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      pane.setAttribute("data-file-drag", "");
      window.clearTimeout(timer);
      timer = window.setTimeout(settle, 1000);
    };
    window.addEventListener("dragenter", lift, true);
    window.addEventListener("dragover", lift, true);
    window.addEventListener("drop", settle, true);
    return () => {
      window.removeEventListener("dragenter", lift, true);
      window.removeEventListener("dragover", lift, true);
      window.removeEventListener("drop", settle, true);
      settle();
    };
  }, [active, phone]);

  // A file may be gone since its folder was read, so nothing starts from its row until the answer is confirmed.
  const rowAt = (path: string | null) => path !== null && (searching ? searched?.hits : lists[parentOf(path)])?.confirmed ? rows.find((row) => row.path === path) : undefined;
  if (edit && !rows.some((row) => row.path === edit.path)) setEdit(null);
  const takes = (to: string, incoming: boolean) => incoming ? lists[folder]?.confirmed !== undefined : rowAt(to) !== undefined;
  const names = (path: string) => lists[path]?.confirmed?.entries.map((entry) => entry.name);
  const refresh = (...more: string[]) => Promise.all([...new Set([folder, ...opened, ...more])].map((path) => load(path).catch(() => {
    setOpened((all) => {
      if (!all.has(path)) return all;
      const next = new Set(all);
      next.delete(path);
      return next;
    });
  })));

  const go = (path: string, remember = true) => {
    if (remember && path !== folder) setTrail((all) => [...all, folder]);
    setFolder(path);
    setQuery("");
    setFound(null);
    setChosen(null);
    setNotice(null);
    setMenu(null);
    treeRef.current?.scrollTo?.({ top: 0 });
  };
  const clearSearch = () => {
    setQuery("");
    setFound(null);
  };
  const back = () => {
    if (searching) return clearSearch();
    const last = trail.at(-1);
    if (last === undefined) return;
    setTrail((all) => all.slice(0, -1));
    go(last, false);
  };
  const up = () => searching ? clearSearch() : go(parentOf(folder));
  const show = (path: string | null, done: Done) => {
    setEdit(null);
    setDrop(null);
    setBinOpen(false);
    if (path === null) {
      setChosen(null);
      binSlot?.querySelector<HTMLElement>(".folders-bin")?.focus({ preventScroll: true });
    } else {
      if (parentOf(path) !== folder || searching) go(parentOf(path));
      setChosen(path);
      reveal.current = path;
    }
    setNotice({ key: done, ok: true });
    void refresh(path === null ? folder : parentOf(path));
  };
  const openRow = (path: string) => {
    if (rowAt(path)) openProjectFile({ threadId, path, src: fileSrc(botId, path) });
  };
  const open = (row: Row, press: MouseEvent<HTMLElement>) => {
    const last = pressed.current;
    if (last?.path === folder && press.detail) {
      const quick = press.timeStamp - last.at < 500;
      if (quick ? Math.hypot(press.clientX - last.x, press.clientY - last.y) < 20 : press.detail > 1) return;
    }
    const again = press.detail > 0 && last?.path === row.path && press.timeStamp - last.at < 500;
    pressed.current = press.detail && !again ? { path: row.path, at: press.timeStamp, x: press.clientX, y: press.clientY } : null;
    setMenu(null);
    if (row.entry.dir) return go(row.path);
    setChosen(row.path);
    setNotice(null);
    if (again) openRow(row.path);
  };
  const toggle = (path: string) => {
    const next = new Set(opened);
    if (next.has(path)) next.delete(path);
    else {
      next.add(path);
      load(path).catch(() => {});
    }
    setOpened(next);
  };
  const manage = (kind: Edit["kind"], row: Row) => {
    setMenu(null);
    setEdit({ kind, path: row.path, dir: row.entry.dir });
  };
  const onKeys = (event: KeyboardEvent<HTMLElement>) => {
    const enter = event.key === "Enter" && event.target instanceof Element && event.target.matches(".folders-name");
    if ((event.key !== "F2" && event.key !== "Delete" && !enter) || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!(event.target instanceof Element) || event.target.closest("input, textarea")) return;
    const path = event.target.closest<HTMLElement>("[data-path]")?.dataset.path ?? chosen;
    const row = rowAt(path);
    if (!row || (event.key !== "F2" && row.entry.dir)) return;
    event.preventDefault();
    if (enter) {
      setChosen(row.path);
      return openRow(row.path);
    }
    manage(event.key === "F2" ? "rename" : "delete", row);
  };

  const fits = (to: string) => dragged !== null && to !== parentOf(dragged.path) && !(dragged.entry.dir && within(dragged.path, to));
  const hover = (event: DragEvent<HTMLElement>, to: string | null, incoming = false) => {
    const files = event.dataTransfer.types.includes("Files");
    if (!files && !event.dataTransfer.types.includes(ROW_TYPE)) return;
    event.preventDefault();
    event.stopPropagation();
    const ok = to !== null && takes(to, incoming) && (files || fits(to));
    event.dataTransfer.dropEffect = ok ? files ? "copy" : "move" : "none";
    setOver(ok ? { to, incoming, move: !files } : null);
    setPointer({ x: event.clientX, y: event.clientY });
  };
  const dropOn = (event: DragEvent<HTMLElement>, to: string, incoming = false) => {
    event.preventDefault();
    event.stopPropagation();
    setOver(null);
    setPointer(null);
    if (!takes(to, incoming)) return;
    if (event.dataTransfer.types.includes("Files")) {
      // The browser forgets the dropped items once this event ends, so they are taken now and read after.
      const take = takeDrop(event.dataTransfer);
      take?.().then((dropped) => dropped && setDrop({ dropped, to, incoming }), () => setNotice({ key: "folders.failed", ok: false }));
      return;
    }
    const from = event.dataTransfer.getData(ROW_TYPE);
    const row = dragged;
    setDragged(null);
    if (row && from === row.path && fits(to)) setEdit({ kind: "move", path: from, dir: row.entry.dir, to });
  };
  const target = (to: string, incoming = false) => phone ? {} : {
    onDragOver: (event: DragEvent<HTMLElement>) => hover(event, to, incoming),
    onDrop: (event: DragEvent<HTMLElement>) => dropOn(event, to, incoming),
  };

  const act = useRef<RowActs>(null!);
  act.current = {
    hover,
    dropOn,
    toggle,
    open,
    drag: (event, row) => {
      if (!rowAt(row.path)) return event.preventDefault();
      setMenu(null);
      startRow(event.dataTransfer, botId, row);
      blank.current ??= Object.assign(document.createElement("canvas"), { width: 1, height: 1 });
      event.dataTransfer.setDragImage(blank.current, 0, 0);
      setDragged(row);
    },
    dragEnd: () => {
      endRow();
      setDragged(null);
      setOver(null);
      setPointer(null);
    },
    add: (row) => {
      if (!rowAt(row.path)) return;
      if (addFolderFile(botId, row)) closePane();
      else setNotice({ key: "folders.failed", ok: false });
    },
    menu: (at) => { if (rowAt(at.path)) setMenu(at); },
  };

  const route = ["", ...(folder ? folder.split("/").map((_, at, all) => all.slice(0, at + 1).join("/")) : [])];
  const crumbs = route.length < 3 ? route : [route[0], route[route.length - 1]];
  const listing = lists[folder]?.shown;
  const failed = searching ? searched?.hits === null : lists[folder] === null;
  const count = rows.length;
  const capped = searching ? searched?.hits?.shown.more : listing?.more;
  const counted = searching && !searched?.hits ? "" : capped ? t("folders.firstOnly", { count }) : searching ? count === 1 ? t("folders.result") : t("folders.results", { count }) : count === 1 ? t("folders.item") : t("folders.items", { count });
  const picked = chosen === null ? undefined : rows.find((row) => row.path === chosen && !row.entry.dir);
  const menuRow = menu ? rowAt(menu.path) : undefined;
  const pin = meta.pin;

  return (
    <section
      className="verify-watch-frame folders-pane"
      data-phone={phone || undefined}
      data-kept={kept} inert={kept ? true : undefined}
      data-maximized={maximized || undefined}
      aria-busy={[folder, ...opened].some((path) => lists[path] && !lists[path].confirmed) || undefined}
      onKeyDown={onKeys}
      onDragOver={(event) => hover(event, null)}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
          setOver(null);
          setPointer(null);
        }
      }}
      onDrop={(event) => {
        event.preventDefault();
        setOver(null);
        setPointer(null);
      }}
    >
      {phone && active && trail.map((_, at) => <BackStep key={at} close={back} />)}
      {phone && active && searching && <BackStep close={clearSearch} />}
      <div className="folders-path">
        <button type="button" className="folders-ico" disabled={!searching && !trail.length} onClick={back} aria-label={t("folders.back")} title={t("folders.back")}><ArrowLeft size={16} aria-hidden="true" /></button>
        <button type="button" className="folders-ico folders-up" disabled={!searching && !folder} onClick={up} aria-label={t("folders.up")} title={t("folders.up")}><ArrowUp size={16} aria-hidden="true" /></button>
        <div className="folders-crumbs">
          {crumbs.map((path, at) => (
            <Fragment key={path}>
              {at > 0 && (route.length > 2
                ? <button type="button" className="folders-crumb" onClick={() => go(parentOf(folder))} title={t("folders.parent")} aria-label={t("folders.parent")}>…</button>
                : <ChevronRight size={12} aria-hidden="true" />)}
              <button type="button" className="folders-crumb" data-root={at === 0 || undefined} onClick={() => go(path)} title={pathText(botName, path)}>
                {at === 0 && <BriefcaseBusiness size={15} aria-hidden="true" />}
                <span className="folders-clip">{path ? nameOf(path) : botName}</span>
              </button>
            </Fragment>
          ))}
        </div>
        <label className="folders-search">
          <Search size={15} aria-hidden="true" />
          <input
            type="search"
            autoComplete="off"
            spellCheck={false}
            value={query}
            placeholder={t("folders.searchIn", { bot: botName })}
            aria-label={t("folders.searchIn", { bot: botName })}
            onChange={(event) => {
              setQuery(event.target.value);
              setChosen(null);
              setNotice(null);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || !query || isImeKey(event.nativeEvent)) return;
              event.preventDefault();
              clearSearch();
            }}
          />
        </label>
      </div>
      {pin !== null && (
        <div className="folders-pins">
          <div className="folders-cap"><Pin size={13} aria-hidden="true" />{t("folders.pinned")}</div>
          <button
            type="button"
            className="folders-incoming"
            data-current={(folder === pin && !searching) || undefined}
            data-target={over?.incoming || undefined}
            title={t("folders.open", { path: pathText(botName, pin) })}
            onClick={() => go(pin)}
            {...target(pin, true)}
          >
            <span className="folders-tray"><Inbox size={19} aria-hidden="true" /></span>
            <span className="folders-grow">
              <strong className="folders-clip">{t("folders.incoming")}</strong>
              <span className="folders-sub folders-small">
                {pin.split("/").map((name, at) => <Fragment key={at}>{at > 0 && <ChevronRight size={11} aria-hidden="true" />}{name}</Fragment>)}
              </span>
            </span>
            <ChevronRight size={16} className="folders-right" aria-hidden="true" />
          </button>
        </div>
      )}
      <div className="folders-heading">
        {(["name", "modified", "size"] as const).map((key) => (
          <button key={key} type="button" data-order={key} aria-pressed={sort.key === key} onClick={() => setSort((now) => ({ key, dir: now.key === key && now.dir === 1 ? -1 : 1 }))}>
            {t(`folders.${key}`)}
            {sort.key === key && (sort.dir === 1 ? <ChevronUp size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />)}
          </button>
        ))}
      </div>
      <div ref={treeRef} className="folders-tree" onScroll={() => setMenu(null)}>
        <div role="list" aria-label={t("folders.files")}>
          {(firstRows ? rows.slice(0, FIRST_ROWS) : rows).map((row) => (
            <FolderRow
              key={row.path}
              {...row}
              botName={botName}
              phone={phone}
              expanded={opened.has(row.path)}
              chosen={chosen === row.path}
              marked={menu?.path === row.path}
              target={over !== null && !over.incoming && over.to === row.path}
              act={act}
            />
          ))}
        </div>
        {!rows.length && (failed || (searching ? searched : listing)) && (
          <div className="folders-empty">{failed ? t("folders.unavailable") : searching ? t("folders.noMatch") : t("folders.empty")}</div>
        )}
      </div>
      {picked && (
        <div className="folders-details">
          <EntryIcon name={picked.entry.name} dir={false} big />
          <div className="folders-grow">
            <div className="folders-clip">{picked.entry.name}</div>
            <small className="folders-small folders-clip">{pathText(botName, parentOf(picked.path))} · {sizeText(picked.entry.size)}</small>
          </div>
          <button type="button" className="folders-ico" onClick={() => setChosen(null)} aria-label={t("folders.closeDetails")} title={t("folders.closeDetails")}><X size={16} aria-hidden="true" /></button>
        </div>
      )}
      <div className="folders-status" role="status">
        {notice
          ? <span className="folders-notice" data-ok={notice.ok || undefined}>{notice.ok && <Check size={15} aria-hidden="true" />}<span className="folders-clip">{t(notice.key)}</span></span>
          : <span className="folders-clip">{counted}</span>}
        <span className="folders-info folders-clip">{searching ? t("folders.searchIn", { bot: botName }) : pathText(botName, folder)}</span>
      </div>
      {binSlot && createPortal(
        <button type="button" className="folders-bin" onClick={() => setBinOpen(true)} title={t("folders.binHint")}>
          <Trash2 size={15} aria-hidden="true" />
          <span>{t("folders.bin")}</span>
          {meta.bin > 0 && <span className="folders-bin-count">{meta.bin}</span>}
        </button>,
        binSlot,
      )}
      {menu && menuRow && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label={t("folders.actions")}
          className={`${MENU_CLASS} folders-menu min-w-[190px]`}
          onKeyDown={(event) => {
            if (event.key === "Escape" || event.key === "Tab") {
              event.preventDefault();
              setMenu(null);
              [...treeRef.current?.querySelectorAll<HTMLElement>("[data-path]") ?? []].find((entry) => entry.dataset.path === menuRow.path)?.querySelector<HTMLElement>(".folders-more")?.focus();
              return;
            }
            menuKeyDown(menuRef, event);
          }}
        >
          <BackStep close={closeMenu} />
          <button type="button" role="menuitem" className={MENU_ROW} onClick={() => manage("move", menuRow)}><FolderInput size={16} aria-hidden="true" />{t("folders.moveTo")}</button>
          <button type="button" role="menuitem" className={MENU_ROW} onClick={() => manage("rename", menuRow)}><Pencil size={16} aria-hidden="true" /><span className="flex-1">{t("folders.rename")}</span><kbd className="folders-key">F2</kbd></button>
          {!menuRow.entry.dir && <button type="button" role="menuitem" className={`${MENU_ROW} text-danger`} onClick={() => manage("delete", menuRow)}><Trash2 size={16} aria-hidden="true" /><span className="flex-1">{t("folders.delete")}</span><kbd className="folders-key">Del</kbd></button>}
        </div>,
        document.body,
      )}
      {pointer && (over || dragged) && createPortal(
        <div className="folders-ghost" style={{ left: pointer.x, top: pointer.y }} aria-hidden="true">
          {dragged && <span className="folders-ghost-sheet"><EntryIcon name={dragged.entry.name} dir={dragged.entry.dir} big /></span>}
          {over && <span className="folders-ghost-label" data-move={over.move || undefined}>
            {over.move ? <FolderInput size={13} /> : <Plus size={13} />}
            <span className="folders-clip">{over.move ? t("folders.dragTo", { name: nameOf(over.to) || botName }) : over.incoming ? t("folders.dropIncoming") : t("folders.dropTo", { name: nameOf(over.to) || botName })}</span>
          </span>}
        </div>,
        document.body,
      )}
      {edit && <EditDialog key={`${edit.kind}:${edit.path}`} edit={edit} botId={botId} botName={botName} platform={searched?.hits?.shown.platform ?? listing?.platform} names={names} onDone={show} onCancel={() => setEdit(null)} />}
      {drop && <CopySheet drop={drop} botId={botId} botName={botName} names={names} onDone={(path) => show(path, "folders.copied")} onCancel={() => setDrop(null)} />}
      {binOpen && <BinDialog botId={botId} botName={botName} onRestored={(path) => show(path, "folders.restored")} onCancel={() => setBinOpen(false)} />}
    </section>
  );
});
