import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Pencil } from "lucide-react";
import { isImeKey } from "@/lib/composer-enter";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import type { UsageBoardAccount } from "@/lib/usage-board";
import { invalidateUsageBoard } from "@/lib/usage-board-client";
import { MENU_ITEM_HOVER } from "@/lib/menu-style";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { useBackLayer } from "@/lib/use-back-layer";
import { guardMenuTouch, scrollsAnchor, scrollsAway } from "@/lib/use-hold-menu";
import { usePresence } from "@/lib/use-presence";
import { MENU_CLASS } from "./MessageMenu";
import { AccountNameEditor, type SavedAccountName } from "./AccountNameEditor";

const PRESS = "transition-transform motion-reduce:transition-none";

export function EditableAccountName({ account, revision, editable, emailName }: { account: UsageBoardAccount; revision: number; editable: boolean; emailName?: string }) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState<(SavedAccountName & { revision: number }) | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const version = useRef(revision);
  version.current = revision;
  const name = saved && saved.revision >= revision ? saved : account;
  // Settings shows the email's name for an account without a nickname; the element is marked so identity checks can allow it.
  const fromEmail = name.nickname === null && emailName ? emailName : undefined;
  const label = <span data-account-name="" data-account-email-name={fromEmail === undefined ? undefined : ""} className="min-w-0 break-keep [overflow-wrap:anywhere]">{fromEmail ?? name.name}</span>;
  useLayoutEffect(() => {
    if (!editing && restoreFocus.current) { restoreFocus.current = false; button.current?.focus(); }
  }, [editing]);
  const close = () => { restoreFocus.current = true; setEditing(false); };
  if (editing) return <AccountNameEditor id={account.id} nickname={name.nickname} inline onClose={close}
    onSaved={(next) => { setSaved({ ...next, revision: version.current }); invalidateUsageBoard(); }} />;
  return editable ? <button ref={button} type="button" data-edit-name="" aria-label={t("accounts.name.edit")}
    onClick={() => setEditing(true)} className="usage-name-button min-w-0 text-left">
    {label}<Pencil size={10} aria-hidden="true" />
  </button> : label;
}

// A press still holds the field at 97 %: this is its place at rest.
function restRect(field: HTMLElement) {
  const rect = field.getBoundingClientRect();
  const left = rect.left + (rect.width - field.offsetWidth) / 2;
  const top = rect.top + (rect.height - field.offsetHeight) / 2;
  return { left, top, right: left + field.offsetWidth, bottom: top + field.offsetHeight, width: field.offsetWidth };
}

/** Shared radio menu for account inspection and settings fields; `field="combobox"` works and reads as the browser's own list does. With `read` that field takes typed text too: it gives the id a text means, or null, and the lines stand in the order of their ids. The form gets that id as `name`; a text that means none stays and stops the form. */
export function AccountPicker({ accounts, viewedId, select, read, name, label, field = false, className, triggerClassName }: {
  accounts: { id: string; name: string; main?: boolean; icon?: ReactNode }[];
  viewedId: string;
  select?: (id: string) => void;
  read?: (text: string) => string | null;
  name?: string;
  label?: string;
  field?: boolean | "combobox";
  className?: string;
  triggerClassName?: string;
}) {
  const { t } = useI18n();
  const id = useId();
  const combobox = field === "combobox";
  const trigger = useRef<HTMLButtonElement & HTMLInputElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const opensAt = useRef(-1);
  const typed = useRef({ text: "", at: 0 });
  const up = useRef(false);
  const handedBack = useRef(false);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [height, setHeight] = useState(0);
  const presence = usePresence(open);
  const viewed = accounts.find((account) => account.id === viewedId) ?? accounts[0]!;
  const meant = draft === null ? viewed?.id : read?.(draft);
  const unreadable = meant === null;
  const marked = meant || viewed?.id;
  const markedAt = read ? accounts.filter((item) => item.id < marked).length : -1;
  const close = () => { setOpen(false); handedBack.current = true; trigger.current?.focus({ preventScroll: !!field }); };
  const take = () => {
    if (unreadable) return;
    if (marked !== viewed?.id) select?.(marked);
    setDraft(null);
  };
  // Letters within a second add up; the same one again goes on to the next line.
  const typedLine = (event: ReactKeyboardEvent, from: number) => {
    const before = event.timeStamp - typed.current.at < 1000 ? typed.current.text : "";
    if (event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey || (event.key === " " && !before)) return -1;
    event.preventDefault();
    const text = before + event.key.toLowerCase();
    typed.current = { text, at: event.timeStamp };
    const again = [...text].every((letter) => letter === text[0]);
    for (let i = again ? 1 : 0; i <= accounts.length; i++) {
      const at = (from + i) % accounts.length;
      if (accounts[at]!.name.toLowerCase().startsWith(again ? text[0]! : text)) return at;
    }
    return -1;
  };
  // Straight to the element: a state would draw the list a frame behind the field it travels with.
  const place = () => {
    if (!field || !trigger.current || !menu.current) return;
    const { style } = menu.current;
    const rect = combobox ? restRect(trigger.current) : trigger.current.getBoundingClientRect();
    const width = Math.min(Math.max(rect.width, !combobox && window.matchMedia?.("(pointer: coarse)").matches ? 304 : 248), window.innerWidth - 16);
    // Names can wrap, so the height counts only at this width.
    style.width = `${width}px`;
    const below = window.innerHeight - rect.bottom - 12;
    const above = rect.top - 12;
    const need = Math.min(menu.current.scrollHeight, 200);
    up.current = up.current ? above >= need || above > below : below < need && above > below;
    const maxHeight = Math.max(0, Math.min(288, up.current ? above : below));
    style.maxHeight = `${maxHeight}px`;
    style.top = `${up.current ? rect.top - Math.min(menu.current.scrollHeight, maxHeight) - 4 : rect.bottom + 4}px`;
    style.left = `${Math.max(8, Math.min(combobox ? rect.left : rect.right - width, window.innerWidth - width - 8))}px`;
  };
  useBackLayer(open, close);
  useLayoutEffect(() => {
    if (field) {
      up.current = false;
      if (open) place();
      return;
    }
    // Keep the menu inside the desk: on a phone sheet the coarse width runs past its edge.
    const element = menu.current;
    const desk = element?.closest("[data-usage-desk]");
    if (!element || !desk) return;
    element.style.maxWidth = "";
    const room = desk.getBoundingClientRect().right - element.getBoundingClientRect().left;
    if (room > 0 && room < element.offsetWidth) element.style.maxWidth = `${Math.floor(room)}px`;
  }, [presence.mounted, open, field, height]);
  useLayoutEffect(() => {
    const line = open && meant && menu.current?.querySelectorAll<HTMLElement>("button")[Math.min(markedAt, accounts.length - 1)];
    if (line) menu.current!.scrollTop = line.offsetTop - (menu.current!.clientHeight - line.offsetHeight) / 2;
  }, [open, meant]);
  // The focus comes back to a typed field with its text selected, as Tab brings it; a new text drops a selection made before it.
  useLayoutEffect(() => {
    if (read && handedBack.current) trigger.current?.select();
    handedBack.current = false;
  });
  useEffect(() => {
    if (!open) return;
    if (!read) (menu.current?.querySelectorAll<HTMLElement>("button")[opensAt.current] ?? menu.current?.querySelector<HTMLElement>('[aria-checked="true"], [aria-selected="true"]'))?.focus();
    if (!field) revealOnOpen(menu.current);
    opensAt.current = -1;
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || menu.current?.contains(event.target) || trigger.current?.contains(event.target)) return;
      // The tap that closes the list must not also press what lies under it, such as the backdrop of a sheet.
      if (combobox && event.pointerType === "touch") guardMenuTouch(document);
      setOpen(false);
    };
    const scroll = (event: Event) => {
      if (!trigger.current || !scrollsAnchor(event, trigger.current)) return;
      if (!scrollsAway(event, trigger.current)) return place();
      setOpen(false);
      trigger.current.focus({ preventScroll: true });
    };
    // A phone keyboard changes only the height: place again there, close on a real size change.
    const width = window.innerWidth;
    const resize = () => {
      if (window.innerWidth === width) setHeight(window.innerHeight);
      else close();
    };
    const dismiss = () => setOpen(false);
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("scroll", scroll, true);
    if (field) {
      window.addEventListener("resize", resize);
      window.addEventListener("blur", dismiss);
    }
    return () => {
      typed.current.text = "";
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("resize", resize);
      window.removeEventListener("blur", dismiss);
    };
  }, [open, field]);
  const popup = presence.mounted && <div ref={menu} id={id} role={combobox ? "listbox" : "menu"} aria-label={label} data-closing={presence.closing || undefined} inert={!!field && presence.closing}
    className={cn(MENU_CLASS, "overflow-y-auto overscroll-contain", field ? "z-[60] origin-top-right" : "absolute -left-1.5 top-full z-10 mt-1 max-h-72 w-[248px] origin-top-left [@media(pointer:coarse)]:w-[304px]", combobox && "origin-top-left")}
    // A press on a line or the scrollbar would take the focus from the typed field, which ends the typing.
    onMouseDown={read && ((event) => event.preventDefault())}
    onBlur={(event) => { if (event.relatedTarget && event.relatedTarget !== trigger.current && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    onKeyDown={(event) => {
      if (event.key === "Tab") { if (field) close(); else setOpen(false); }
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setDraft(null); close(); }
      if (field && event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        if (document.activeElement instanceof HTMLButtonElement && menu.current?.contains(document.activeElement)) document.activeElement.click();
      }
      const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
          : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items[next]?.focus();
      } else if (read) {
        if (event.key.length !== 1 || event.key === " " || event.ctrlKey || event.metaKey || event.altKey) return;
        trigger.current?.focus({ preventScroll: true });
        trigger.current?.select();
      } else if (combobox) items[typedLine(event, index)]?.focus();
    }}>
    {accounts.map((item) => <button key={item.id} data-list-press={item.id} type="button" role={combobox ? "option" : "menuitemradio"} tabIndex={-1}
      aria-label={item.main ? `${item.name} ${t("accounts.main")}` : undefined}
      aria-disabled={!select || undefined} aria-checked={combobox ? undefined : item.id === marked} aria-selected={combobox ? item.id === marked : undefined} onClick={() => {
        if (field && !open) return;
        if (!field || item.id !== viewed?.id) select?.(item.id);
        setDraft(null);
        // A pick that moves focus (Usage focuses the account it brings into view) keeps it there.
        if (menu.current?.contains(document.activeElement)) close(); else setOpen(false);
      }}
      className={cn("flex min-h-9 w-full items-center gap-2 px-3 py-1.5 text-left text-[13px] font-normal text-ink [@media(pointer:coarse)]:min-h-11", MENU_ITEM_HOVER,
        field && "gap-3 px-3.5 py-2 text-[14px]", item.id === marked && "bg-raised/50")}>
      {item.icon && <span aria-hidden="true" className={cn("shrink-0 text-ink-secondary", field && "flex size-5 items-center justify-center")}>{item.icon}</span>}
      <span className={cn("min-w-0 flex-1", combobox ? "break-keep [overflow-wrap:anywhere]" : "truncate")}>{item.name}</span>
      {item.main && <span className="shrink-0 text-[12px] text-ink-secondary">{t("accounts.main")}</span>}
      {field && <span className="size-4 shrink-0">{item.id === marked && <Check size={16} aria-hidden="true" />}</span>}
    </button>)}
  </div>;
  const look = cn("flex h-7 min-w-0 items-center gap-1.5 pr-1.5 text-[13px] font-medium text-ink [@media(pointer:coarse)]:h-11",
    field && "h-auto w-full justify-between rounded-lg bg-control px-2 py-1.5 font-normal", triggerClassName);
  const arrow = <ChevronDown size={12} aria-hidden="true" className={cn("shrink-0 text-ink-secondary transition-transform motion-reduce:transition-none", open && "rotate-180", read && "pointer-events-none absolute right-[13px]")} />;
  return (
    // The menu sits inside: a press that scaled it too read as a double flicker before the close.
    <div className={cn("relative flex min-w-0 items-center", !field && "-ml-1.5 rounded-[3px] [corner-shape:bevel] pl-1.5 hover:bg-raised-hover has-[>button:active]:bg-raised-hover", PRESS,
      !presence.mounted && "has-[>button:active]:scale-[0.97]", !field && open && "bg-raised-hover", className)}>
      {read ? <><input type="hidden" name={name} value={meant ?? ""} /><input ref={trigger} type="text" role="combobox" aria-label={label} aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? id : undefined}
        // Matches nothing: the browser stops the form and says so at the field.
        required pattern={unreadable ? "(?!)" : undefined} aria-invalid={unreadable || undefined}
        autoComplete="off" spellCheck={false} value={draft ?? viewed?.name ?? ""} onChange={(event) => setDraft(event.target.value)}
        onClick={(event) => { if (!open) event.currentTarget.select(); setOpen(!open); }}
        onBlur={(event) => { take(); if (!menu.current?.contains(event.relatedTarget)) setOpen(false); }}
        onKeyDown={(event) => {
          if (isImeKey(event.nativeEvent)) return;
          // With the list closed this Enter goes on to the form, which says why it stops.
          if (event.key === "Enter" && !open && unreadable) return;
          const down = event.key === "ArrowDown";
          if (down || event.key === "ArrowUp") {
            event.preventDefault();
            if (!open) return setOpen(true);
            const lines = menu.current!.querySelectorAll<HTMLElement>("button");
            const next = markedAt + (!down ? -1 : accounts[markedAt]?.id === marked ? 1 : 0);
            lines[(next + lines.length) % lines.length]?.focus();
          } else if ((event.key === "Enter" || event.key === "Escape") && (open || draft !== null)) {
            event.preventDefault();
            event.stopPropagation();
            if (event.key === "Enter") take(); else setDraft(null);
            close();
          }
        }}
        className={cn(look, "pr-8")} />{arrow}</> : <button ref={trigger} type="button" role={combobox ? "combobox" : undefined} disabled={!viewed} aria-label={label ?? t("accounts.choose", { account: viewed?.name ?? "" })}
        aria-describedby={field && !combobox ? `${id}-value` : undefined}
        aria-haspopup={combobox ? "listbox" : "menu"} aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}
        onKeyDown={(event) => {
          if (field && (event.key === "ArrowDown" || event.key === "ArrowUp")) { event.preventDefault(); setOpen(true); }
          if (!combobox || open) return;
          const at = event.key === "Home" ? 0 : event.key === "End" ? accounts.length - 1 : typedLine(event, accounts.indexOf(viewed));
          if (at < 0) return;
          event.preventDefault();
          opensAt.current = at;
          setOpen(true);
        }}
        className={look}>
        {viewed?.icon && <span aria-hidden="true" className="shrink-0">{viewed.icon}</span>}
        <span id={field ? `${id}-value` : undefined} data-account-name={field ? undefined : ""} data-hero-name={field ? undefined : ""} className="min-w-0 truncate">{viewed?.name}</span>
        {arrow}
      </button>}
      {field ? popup && createPortal(popup, document.fullscreenElement ?? document.body) : popup}
    </div>
  );
}
