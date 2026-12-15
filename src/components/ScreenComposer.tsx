import { useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { File } from "lucide-react";
import { sectionPeers } from "../../shared/chat-mentions";
import { request } from "@/lib/api-request";
import { useI18n } from "@/lib/i18n";
import { useStore, type Bot } from "@/state/store";
import { BotAvatar } from "./Avatar";

const editor = '[data-testid="composer-editor"]';
const picker = '[data-composer-item-id="slash:model"]';
const originalHint = "Ask anything. @ files, $ skills, / commands";
const fold = (text: string) => text.normalize("NFC").toLowerCase();

type Editor = HTMLElement & {
  editor?: {
    state: { selection: { from: number; $from: { parentOffset: number; parent: { textBetween(start: number, end: number): string } } } };
    commands: {
      deleteRange(range: { from: number; to: number }): boolean;
      insertContentAt(range: { from: number; to: number }, nodes: object[]): boolean;
    };
  };
};

function cursor(doc: Document) {
  const input = doc.querySelector<Editor>(editor)?.editor;
  if (!input) return;
  const { from, $from } = input.state.selection;
  return { from, text: $from.parent.textBetween(0, $from.parentOffset), commands: input.commands };
}

function controls(doc: Document) {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  function model(event: Event) {
    const input = cursor(doc);
    const token = input?.text.match(/\/[^\s/]*$/)?.[0];
    if (!input || !token) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    input.commands.deleteRange({ from: input.from - token.length, to: input.from });
    window.dispatchEvent(new Event("orbit:open-model-picker"));
  }
  doc.addEventListener("keydown", event => {
    if (event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        !["Tab", "Enter"].includes(event.key) || !(event.target as Element).closest?.(editor)) return;
    if (doc.querySelector(picker + '[aria-selected="true"]')) model(event);
  }, options);
  doc.addEventListener("click", event => {
    const target = event.target as Element;
    if (target.closest?.(picker)) return model(event);
    if (target.closest?.("[data-composer-mention-chip]")?.textContent?.includes("\u2063@")) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, options);
  return () => controller.abort();
}

type Menu = { drawer: HTMLElement; query: string };

export function ScreenComposer({ doc, bot, url }: { doc: Document; bot: Bot; url: string }) {
  const { t } = useI18n();
  const hint = t("composer.placeholderAt", { name: bot.name });
  const [menu, setMenu] = useState<Menu>();

  useLayoutEffect(() => controls(doc), [doc]);
  useLayoutEffect(() => {
    let current: Menu | undefined;
    function update() {
      const box = doc.querySelector<HTMLElement>(editor);
      const aria = box?.getAttribute("aria-placeholder");
      if (box && aria && aria !== hint && (aria === originalHint || aria === box.dataset.winkHint)) {
        box.dataset.winkHint = hint;
        box.setAttribute("aria-placeholder", hint);
      }
      const desktop = box?.parentElement?.parentElement?.querySelector<HTMLElement>(".text-placeholder");
      const phone = doc.querySelector<HTMLElement>("[data-chat-composer-transition-prompt].text-placeholder");
      for (const placeholder of [desktop, phone]) {
        if (!placeholder || placeholder.childElementCount || placeholder.textContent === hint) continue;
        if (placeholder.textContent === (placeholder === phone ? "Ask anything..." : originalHint) ||
            placeholder.dataset.winkHint === placeholder.textContent) {
          placeholder.dataset.winkHint = hint;
          placeholder.textContent = hint;
        }
      }
      const drawer = doc.querySelector<HTMLElement>("[data-composer-command-drawer]");
      const query = drawer && cursor(doc)?.text.match(/(?:^|\s)@([^\s@]*)$/u)?.[1];
      if (drawer && query != null) {
        if (current?.drawer === drawer && current.query === query) return;
        current = { drawer, query };
      } else if (current) current = undefined;
      else return;
      setMenu(current);
    }
    const observer = new MutationObserver(update);
    observer.observe(doc.body, { childList: true, subtree: true, characterData: true, attributeFilter: ["aria-placeholder"] });
    doc.addEventListener("input", update);
    update();
    return () => { observer.disconnect(); doc.removeEventListener("input", update); };
  }, [doc, hint]);

  return menu && createPortal(<Mentions key={menu.query} bot={bot} menu={menu} url={url} />, menu.drawer);
}

function Mentions({ bot, menu: { drawer, query }, url }: { bot: Bot; menu: Menu; url: string }) {
  const { state } = useStore();
  const doc = drawer.ownerDocument;
  const [files, setFiles] = useState<string[]>([]);
  const term = fold(query);
  const peers = sectionPeers(state.bots, bot).filter(peer => fold(peer.name).includes(term));
  const keys = [...peers.map(peer => "bot:" + peer.id), ...files.map(path => "file:" + path)];
  const count = keys.length;
  const [selected, setSelected] = useState<string | undefined>(keys[0]);
  let active = selected === undefined ? 0 : keys.indexOf(selected);
  // Files can move into the old bot's slot when the list shrinks.
  if (active < 0) {
    const remaining = selected?.startsWith("bot:") && peers.length ? peers.length : count;
    active = Math.max(0, remaining - 1);
  }
  if (selected !== keys[active]) setSelected(keys[active]);

  useLayoutEffect(() => {
    const controller = new AbortController();
    request(url + "mention-files?query=" + encodeURIComponent(query), { signal: controller.signal })
      .then(rows => { if (Array.isArray(rows)) setFiles(rows); }).catch(() => {});
    return () => controller.abort();
  }, [url, query]);

  function pick(index: number) {
    const input = cursor(doc);
    if (!input?.text.endsWith("@" + query)) return;
    const peer = peers[index];
    const path = peer ? "\u2063@" + peer.name : files[index - peers.length];
    if (!path) return;
    const source = peer ? "@" + peer.name : "[" + path.split("/").pop()!.replace(/[\\[\]]/g, "\\$&") +
      "](./" + path.split("/").map(encodeURIComponent).join("/").replaceAll("(", "%28").replaceAll(")", "%29") + ")";
    input.commands.insertContentAt({ from: input.from - query.length - 1, to: input.from }, [
      { type: "composer-mention", attrs: { path, source } }, { type: "text", text: " " },
    ]);
  }

  useLayoutEffect(() => {
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    doc.addEventListener("beforeinput", event => {
      if (event.isComposing || event.inputType !== "insertText" || event.data !== " " || !(event.target as Element).closest?.(editor)) return;
      const exact = peers.findIndex(peer => fold(peer.name) === term);
      if (exact < 0) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      pick(exact);
    }, options);
    doc.addEventListener("keydown", event => {
      if (event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
          !["ArrowUp", "ArrowDown", "Enter", "Tab"].includes(event.key) || !(event.target as Element).closest?.(editor)) return;
      if (!count && !drawer.querySelector("[data-composer-item-id]")) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!count) return;
      if (event.key === "Enter" || event.key === "Tab") pick(active);
      else setSelected(keys[(active + (event.key === "ArrowUp" ? -1 : 1) + count) % count]);
    }, options);
    return () => controller.abort();
  });

  useLayoutEffect(() => {
    drawer.toggleAttribute("data-mentions-open", count > 0);
    return () => drawer.removeAttribute("data-mentions-open");
  }, [drawer, count]);

  useLayoutEffect(() => {
    drawer.querySelector<HTMLElement>('[data-wink-mentions] [aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [active, selected]);
  return <div data-wink-mentions role="listbox">
    {Array.from({ length: count }, (_, index) => {
      const peer = peers[index];
      const file = files[index - peers.length];
      const path = peer ? "\u2063@" + peer.name : file;
      return <div key={keys[index]} role="option" aria-selected={active === index}
        data-composer-item-id={"path:file:" + path} onMouseMove={() => setSelected(keys[index])}
        onMouseDown={event => event.preventDefault()} onClick={() => pick(index)}>
        {peer ? <span data-bot-face><BotAvatar bot={peer} size={26} /></span> : <File size={16} />}
        <span>{peer?.name ?? file}</span>
      </div>;
    })}
  </div>;
}
