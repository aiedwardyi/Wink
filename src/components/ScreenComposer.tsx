import { useId, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { File } from "lucide-react";
import { pickedMention, sectionPeers } from "../../shared/chat-mentions";
import { request } from "@/lib/api-request";
import { screenRowDrop } from "@/lib/folder-row-drop";
import { appendPastedText, attachmentImageUrl, splitAttachedImages, type ImageAttachment, type PasteAttachment } from "@/lib/composer-attachments";
import { onUploadJobs, uploadJobs } from "@/lib/big-upload";
import { useI18n } from "@/lib/i18n";
import { botDraftId, discardReplyDraft, failedComposerSends, forgetFailedComposerSend, getDraftAttachments, mentionPicks, replyDraft, restoreComposerDraft, restoredSendId, setDraft, setDraftAttachments, storedDraft } from "@/lib/drafts";
import { useStore, type Bot } from "@/state/store";
import { BotAvatar } from "./Avatar";
import { quoteText } from "./ChatFrameActions";

const editor = '[data-testid="composer-editor"]';
const picker = '[data-composer-item-id="slash:model"]';
const originalHint = "Ask anything. @ files, $ skills, / commands";
const fold = (text: string) => text.normalize("NFC").toLowerCase();

export type Editor = HTMLElement & {
  editor?: {
    isEmpty: boolean;
    getText?(options: { blockSeparator: string }): string;
    state: { selection: { from: number; empty?: boolean; $from: { parentOffset: number; parent: { textBetween(start: number, end: number): string } } } };
    commands: {
      clearContent?(): boolean;
      deleteRange(range: { from: number; to: number }): boolean;
      insertContentAt(range: { from: number; to: number }, nodes: object[]): boolean;
    };
  };
};

const arrived = (bot: Bot, sendId?: string) => !!sendId && bot.messages.some(message => message.sendId === sendId);

// Keep a half-typed line in reach when the saved chat takes over. Leave rich
// drafts with their editor so a mention or picture never becomes plain text.
export function takeTypedLine(doc: Document, bot: Bot) {
  const box = doc.querySelector<Editor>(editor);
  const input = box?.editor;
  if (!box || !input || input.isEmpty || box.querySelector("[contenteditable=false]") ||
      doc.querySelector("[data-chat-composer-expanded-image], [data-chat-composer-resting-images]")) return;
  const id = botDraftId(bot.id, bot.threadId);
  const text = input.getText?.({ blockSeparator: "\n" });
  if (!text || storedDraft(id) || getDraftAttachments(localStorage, id).length) return;
  if (input.commands.clearContent?.()) restoreComposerDraft(id, { text, attachments: [] });
}

/** The first line of the message an unsent reply belongs to, as a quote above the reply. */
function replyQuote(bot: Bot) {
  const text = bot.messages.find(message => message.id === replyDraft(bot.threadId))?.text ?? "";
  return quoteText(splitAttachedImages(text).display);
}

// Words that were typed or failed to send before this chat opened here move into
// its empty box, which saves them from then on. A draft with attachments moves below.
function previousDraft(bot: Bot) {
  const { threadId } = bot;
  const id = botDraftId(bot.id, threadId);
  const typed = storedDraft(id);
  if (getDraftAttachments(localStorage, id).length) return;
  const unsent = failedComposerSends(id).filter(send => send.threadId === threadId && !arrived(bot, send.sendId));
  const text = [...unsent.map(send => send.text), arrived(bot, restoredSendId(id)) ? "" : replyQuote(bot) + typed]
    .filter(part => part.trim()).join("\n\n");
  if (!text) return;

  let done = false;
  return (box: Editor) => {
    const input = box.editor;
    if (done || !input) return;
    done = true;
    if (!input.isEmpty || storedDraft(id) !== typed ||
        !input.commands.insertContentAt({ from: 1, to: 1 }, [{ type: "text", text }])) return;
    for (const send of unsent) forgetFailedComposerSend(id, send.id);
    setDraft(localStorage, id, "");
    discardReplyDraft(id, threadId);
  };
}

/** The typed text with each long paste back where it was pasted. */
function unfolded(text: string, pastes: PasteAttachment[]) {
  const placed = (paste: PasteAttachment) => paste.at !== undefined && paste.at < text.length;
  // Last place first, so the places before it still match the typed text.
  const whole = pastes.filter(placed).sort((a, b) => a.at! - b.at!)
    .reduceRight((all, paste) => all.slice(0, paste.at) + paste.text + all.slice(paste.at), text);
  return pastes.filter(paste => !placed(paste)).reduce((all, paste) => appendPastedText(all, paste.text), whole);
}

async function readPictures(items: ImageAttachment[], signal: AbortSignal) {
  const pictures = new Map<string, ArrayBuffer>();
  for (const item of items) {
    const url = attachmentImageUrl(item.path);
    if (!url) continue;
    try {
      const response = await fetch(url, { signal });
      if (response.ok) pictures.set(item.id, await response.arrayBuffer());
    } catch { /* It goes along as a link. */ }
  }
  return pictures;
}

// The page takes a picture only as a pasted file, so pictures are read first.
// Any other file goes along as a link to where it is saved.
function previousAttachments(doc: Document, bot: Bot) {
  const id = botDraftId(bot.id, bot.threadId);
  const controller = new AbortController();
  // A file that is still uploading goes along with its words, so both wait until it is saved.
  const uploading = () => getDraftAttachments(localStorage, id).some(item => {
    const phase = item.kind === "upload" && uploadJobs().get(item.id)?.phase;
    return phase && phase !== "failed" && phase !== "done";
  });
  if (uploading()) {
    const stop = onUploadJobs(() => {
      if (uploading()) return;
      stop();
      moveAttachments(doc, id, bot, controller.signal);
    });
    controller.signal.addEventListener("abort", stop);
  } else moveAttachments(doc, id, bot, controller.signal);
  return () => controller.abort();
}

function moveAttachments(doc: Document, id: string, bot: Bot, signal: AbortSignal) {
  const typed = storedDraft(id);
  const saved = getDraftAttachments(localStorage, id);
  if (!saved.length || mentionPicks(id) || arrived(bot, restoredSendId(id))) return;

  const quote = replyQuote(bot);
  const pastes = saved.filter(item => item.kind === "paste");
  const images = saved.filter(item => item.kind === "image");
  const files = saved.filter(item => item.kind === "image" || item.kind === "file");
  void readPictures(images, signal).then(pictures => {
    if (signal.aborted) return;
    const observer = new MutationObserver(move);
    signal.addEventListener("abort", () => observer.disconnect());
    observer.observe(doc.body, { childList: true, subtree: true });
    move();

    function move() {
      const box = doc.querySelector<Editor>(editor);
      const view = doc.defaultView;
      if (!box?.editor || !view) return;
      observer.disconnect();
      // Another window can change this draft while its pictures are read.
      if (!box.editor.isEmpty || storedDraft(id) !== typed || mentionPicks(id) ||
        JSON.stringify(getDraftAttachments(localStorage, id)) !== JSON.stringify(saved) ||
        doc.querySelector("[data-chat-composer-expanded-image], [data-chat-composer-resting-images]")) return;

      const clipboardData = new view.DataTransfer();
      for (const image of images) {
        const data = pictures.get(image.id);
        if (data) clipboardData.items.add(new view.File([data], image.name, { type: image.mime }));
      }
      const pasted = pictures.size > 0 &&
        !box.dispatchEvent(new view.ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
      const links = files.filter(item => !pasted || !pictures.has(item.id));
      const text = quote + unfolded(typed, pastes);
      const nodes: object[] = text ? [{ type: "text", text: links.length && !/\s$/.test(text) ? text + " " : text }] : [];
      for (const { name, path } of links) {
        const source = "[" + name.replace(/[\\[\]]/g, "\\$&") + "](" +
          encodeURI(path).replace(/[()&#?]/g, char => "%" + char.charCodeAt(0).toString(16)) + ")";
        nodes.push(...mentionNodes(path, source));
      }
      if (nodes.length && !box.editor.commands.insertContentAt({ from: 1, to: 1 }, nodes)) return;
      setDraft(localStorage, id, "");
      discardReplyDraft(id, bot.threadId);
      // An unfinished upload cannot move yet. It stays where it can still finish.
      const moved = new Set([...pastes, ...files].map(item => item.id));
      setDraftAttachments(localStorage, id, saved.filter(item => !moved.has(item.id)));
    }
  });
}

function cursor(doc: Document) {
  const input = doc.querySelector<Editor>(editor)?.editor;
  if (!input) return;
  const { from, $from, empty } = input.state.selection;
  return { from, empty, text: $from.parent.textBetween(0, $from.parentOffset), commands: input.commands };
}

function mentionNodes(path: string, source?: string) {
  source ??= "[" + path.split("/").pop()!.replace(/[\\[\]]/g, "\\$&") +
    "](./" + path.split("/").map(encodeURIComponent).join("/").replaceAll("(", "%28").replaceAll(")", "%29") + ")";
  return [{ type: "composer-mention", attrs: { path, source } }, { type: "text", text: " " }];
}

function mentionAtCursor(doc: Document) {
  const input = cursor(doc);
  if (!input || input.empty === false) return;
  const query = input.text.match(/(?:^|\s)@([^\s@]*)$/u)?.[1];
  if (query != null) return { ...input, query };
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
  useLayoutEffect(() => screenRowDrop(doc, bot.id, path => {
    const input = cursor(doc);
    if (!input) return;
    const nodes = mentionNodes(path);
    if (/\S$/.test(input.text)) nodes.unshift({ type: "text", text: " " });
    input.commands.insertContentAt({ from: input.from, to: input.from }, nodes);
  }), [doc, bot.id]);
  useLayoutEffect(() => previousAttachments(doc, bot), [doc, bot.id, bot.threadId]);
  useLayoutEffect(() => {
    const restore = previousDraft(bot);
    let current: Menu | undefined;
    function update() {
      const box = doc.querySelector<Editor>(editor);
      if (box) restore?.(box);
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
      const query = drawer && mentionAtCursor(doc)?.query;
      if (drawer && query != null) {
        if (current?.drawer === drawer && current.query === query) return;
        current = { drawer, query };
      } else if (current) current = undefined;
      else return;
      setMenu(current);
    }
    const observer = new MutationObserver(update);
    observer.observe(doc.body, { childList: true, subtree: true, characterData: true, attributeFilter: ["aria-placeholder"] });
    const followCaret = () => {
      if (current || doc.querySelector("[data-composer-command-drawer]")) update();
    };
    doc.addEventListener("input", update);
    doc.addEventListener("selectionchange", followCaret);
    update();
    return () => {
      observer.disconnect();
      doc.removeEventListener("input", update);
      doc.removeEventListener("selectionchange", followCaret);
    };
  }, [doc, hint, bot.id, bot.threadId]);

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

  function pick(index: number, explicit = true) {
    const input = mentionAtCursor(doc);
    if (input?.query !== query) return;
    const peer = peers[index];
    const path = peer ? "\u2063@" + peer.name : files[index - peers.length];
    if (!path) return;
    const nodes = mentionNodes(path, peer ? pickedMention(peer, explicit) : undefined);
    input.commands.insertContentAt({ from: input.from - query.length - 1, to: input.from }, nodes);
  }

  useLayoutEffect(() => {
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    doc.addEventListener("beforeinput", event => {
      if (event.isComposing || event.inputType !== "insertText" || event.data !== " " || !(event.target as Element).closest?.(editor)) return;
      const exact = peers.findIndex(peer => fold(peer.name) === term);
      if (exact < 0 || mentionAtCursor(doc)?.query !== query) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      pick(exact, false);
    }, options);
    doc.addEventListener("keydown", event => {
      if (event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
          !["ArrowUp", "ArrowDown", "Enter", "Tab"].includes(event.key) || !(event.target as Element).closest?.(editor)) return;
      if (!count || mentionAtCursor(doc)?.query !== query) {
        // Escape clears the page's trigger synchronously. The original key then
        // reaches the editor without accepting an invisible project or thread.
        const selected = drawer.querySelector('[data-composer-item-id][aria-selected="true"]') ??
          drawer.querySelector("[data-composer-item-id]");
        const view = doc.defaultView;
        if (view && selected && view.getComputedStyle(selected).display === "none") {
          event.target?.dispatchEvent(new view.KeyboardEvent("keydown", {
            key: "Escape", code: "Escape", bubbles: true, cancelable: true,
          }));
        }
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.key === "Enter" || event.key === "Tab") pick(active);
      else setSelected(keys[(active + (event.key === "ArrowUp" ? -1 : 1) + count) % count]);
    }, options);
    return () => controller.abort();
  });

  const listId = useId();
  const optionIds = keys.map(key => listId + "-" + encodeURIComponent(key));
  const activeId = optionIds[active];
  useLayoutEffect(() => {
    if (!count) return;
    drawer.setAttribute("data-mentions-open", "");
    // The page can announce an empty file search even while bots match.
    const status = doc.querySelector(editor)?.closest("form")?.querySelector('.sr-only[role="status"][aria-atomic="true"]');
    const hidden = status?.getAttribute("aria-hidden");
    status?.setAttribute("aria-hidden", "true");
    return () => {
      drawer.removeAttribute("data-mentions-open");
      if (hidden == null) status?.removeAttribute("aria-hidden");
      else status?.setAttribute("aria-hidden", hidden);
    };
  }, [doc, drawer, count]);

  useLayoutEffect(() => {
    const box = doc.querySelector(editor);
    if (!box || !activeId) return;
    // Remember the latest page selection, including updates while this list is open.
    const links = [
      { name: "aria-controls", value: listId, previous: box.getAttribute("aria-controls") },
      { name: "aria-activedescendant", value: activeId, previous: box.getAttribute("aria-activedescendant") },
    ];
    const sync = () => {
      for (const link of links) {
        const current = box.getAttribute(link.name);
        if (current === link.value) continue;
        link.previous = current;
        box.setAttribute(link.name, link.value);
      }
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(box, { attributeFilter: links.map(link => link.name) });
    return () => {
      observer.disconnect();
      for (const { name, value, previous } of links) {
        if (box.getAttribute(name) !== value) continue;
        if (previous == null) box.removeAttribute(name);
        else box.setAttribute(name, previous);
      }
    };
  }, [doc, listId, activeId]);

  useLayoutEffect(() => {
    drawer.querySelector<HTMLElement>('[data-wink-mentions] [aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [active, selected]);
  return <div id={listId} data-wink-mentions role="listbox">
    {Array.from({ length: count }, (_, index) => {
      const peer = peers[index];
      const file = files[index - peers.length];
      const path = peer ? "\u2063@" + peer.name : file;
      return <div key={keys[index]} id={optionIds[index]} role="option" aria-selected={active === index}
        data-composer-item-id={"path:file:" + path} onMouseMove={() => setSelected(keys[index])}
        onMouseDown={event => event.preventDefault()} onClick={() => pick(index)}>
        {peer ? <span data-bot-face><BotAvatar bot={peer} size={26} /></span> : <File size={16} />}
        <span>{peer?.name ?? file}</span>
      </div>;
    })}
  </div>;
}
