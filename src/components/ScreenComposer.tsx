import { useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { File, Paperclip } from "lucide-react";
import { pickedMention, sectionPeers } from "../../shared/chat-mentions";
import { request } from "@/lib/api-request";
import { folderFilePath, projectFolder, screenRowDrop } from "@/lib/folder-row-drop";
import { appendPastedText, attachmentImageUrl, fitsOneSend, sentAttachments, splitAttachedImages, type ImageAttachment, type PasteAttachment } from "@/lib/composer-attachments";
import { holdReload } from "@/lib/reload-hold";
import { keepPageFiles, pageComposer, savePageFiles } from "@/lib/t3-screen";
import { forgetPictures } from "@/lib/waiting-pictures";
import { reconnecting } from "@/state/waiting-sends";
import { earlierPageCommands, holdPageSend, unconfirmedSends } from "@/lib/unsent";
import { useI18n } from "@/lib/i18n";
import { botDraftId, discardReplyDraft, failedComposerSends, forgetFailedComposerSend, getDraftAttachments, mentionPicks, replyDraft, restoredSendId, setDraft, setDraftAttachments, storedDraft } from "@/lib/drafts";
import { useStore, type Bot } from "@/state/store";
import { BotAvatar } from "./Avatar";
import { quoteText } from "./ChatFrameActions";

declare global {
  interface Document {
    winkSendModel?: Bot["modelSelection"];
    winkSendAfter?: boolean;
    winkSending?: string;
    winkSubmitting?: () => boolean;
    winkMessageId?: string;
  }
}

const editor = '[data-testid="composer-editor"]';
const submit = '[data-chat-composer-form] button[type="submit"], button[data-chat-composer-transition-actions]';
const filePicker = 'input[type="file"][multiple]';
const picker = '[data-composer-item-id="slash:model"]';
// The page's own words for an empty message box, in each language the app offers.
const pageHints = new Set([
  "Ask anything. @ files, $ skills, / commands", "Ask anything...",
  "무엇이든 물어보세요. @ 파일, $ 스킬, / 명령", "무엇이든 물어보세요...",
]);
const fold = (text: string) => text.normalize("NFC").toLowerCase();

export type Editor = HTMLElement & {
  editor?: {
    isEmpty: boolean;
    getText?(options: { blockSeparator: string }): string;
    state: {
      selection: { from: number; empty?: boolean; $from: { parentOffset: number; parent: { textBetween(start: number, end: number): string } } };
      doc: { descendants(visit: (node: { type: { name: string }; attrs: { path?: string } }) => void): void };
    };
    commands: {
      clearContent?(): boolean;
      setTextSelection?(range: { from: number; to: number }): boolean;
      deleteRange(range: { from: number; to: number }): boolean;
      insertContentAt(range: { from: number; to: number }, nodes: object[]): boolean;
    };
  };
};

const arrived = (bot: Bot, sendId?: string) => !!sendId && bot.messages.some(message => message.sendId === sendId);

export function hasRichDraft(doc: Document) {
  return !!(doc.querySelector(editor)?.querySelector("[contenteditable=false], [data-composer-mention-chip]") ||
    doc.querySelector("[data-chat-composer-expanded-image], [data-chat-composer-resting-images]"));
}

// Only plain text can move to the saved chat without losing part of the draft.
export function takeTypedLine(doc: Document, bot: Bot, send?: (text: string, draftId: string) => boolean) {
  const box = doc.querySelector<Editor>(editor);
  const input = box?.editor;
  if (!input || input.isEmpty || hasRichDraft(doc)) return;
  const id = botDraftId(bot.id, bot.threadId);
  const text = input.getText?.({ blockSeparator: "\n" });
  const previous = storedDraft(id);
  if (!text || (previous && send) || getDraftAttachments(localStorage, id).length) return;
  if (send && (!text.trim() || !fitsOneSend(text))) return;
  if (!input.commands.clearContent) return false;
  if (send ? !send(text, id) : !setDraft(localStorage, id, previous ? previous + "\n\n" + text : text)) return false;
  return input.commands.clearContent();
}

/** The first line of the message an unsent reply belongs to, as a quote above the reply. */
function replyQuote(bot: Bot, replyToId = replyDraft(bot.threadId)) {
  const text = bot.messages.find(message => message.id === replyToId)?.text ?? "";
  return quoteText(splitAttachedImages(text).display);
}

/** Messages that failed to send, each with its files. A tag still among the words is not a file. */
function failedSends(bot: Bot) {
  return failedComposerSends(botDraftId(bot.id, bot.threadId))
    .filter(send => !send.returned && !send.savedPictures && send.threadId === bot.threadId && !arrived(bot, send.sendId))
    .map(send => {
      const words = send.requestText.includes("<pasted-text ") ? splitAttachedImages(send.requestText).display : send.text;
      return {
        id: send.id,
        text: replyQuote(bot, send.replyToId ?? "") + words,
        files: sentAttachments(send.requestText).filter(({ tags }) => !tags.some(tag => words.includes(tag))).map(({ attachment }) => attachment),
      };
    });
}

// Words that were typed or failed to send before this chat opened here move into
// its empty box, which saves them from then on. Anything with attachments moves below.
function previousDraft(bot: Bot) {
  const { threadId } = bot;
  const id = botDraftId(bot.id, threadId);
  const typed = storedDraft(id);
  const unsent = failedSends(bot);
  if (getDraftAttachments(localStorage, id).length || unsent.some(send => send.files.length)) return;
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
  const pictures = new Map<string, { data: ArrayBuffer; type: string }>();
  for (const { path, mime } of items) {
    const url = attachmentImageUrl(path);
    if (!url) continue;
    try {
      const response = await fetch(url, { signal });
      // A message that failed to send names only the path of its picture.
      if (response.ok) pictures.set(path, { data: await response.arrayBuffer(), type: mime || response.headers.get("content-type") || "" });
    } catch { /* It goes along as a link. */ }
  }
  return pictures;
}

// The page takes a picture only as a pasted file, so pictures are read first.
// Any other file goes along as a link to where it is saved.
function previousAttachments(doc: Document, bot: Bot) {
  const id = botDraftId(bot.id, bot.threadId);
  const controller = new AbortController();
  moveAttachments(doc, id, bot, controller.signal);
  return () => controller.abort();
}

function moveAttachments(doc: Document, id: string, bot: Bot, signal: AbortSignal) {
  const typed = storedDraft(id);
  const saved = getDraftAttachments(localStorage, id);
  const unsent = failedSends(bot);
  const attached = [...unsent.flatMap(send => send.files), ...saved];
  const landed = arrived(bot, restoredSendId(id));
  if (!attached.length || saved.length && (saved.some(item => item.kind === "upload") || mentionPicks(id) || landed)) return;

  const text = [...unsent.map(send => send.text), landed ? "" : replyQuote(bot) + unfolded(typed, saved.filter(item => item.kind === "paste"))]
    .filter(part => part.trim()).join("\n\n");
  const images = attached.filter(item => item.kind === "image");
  const files = attached.filter(item => item.kind === "image" || item.kind === "file");
  const stored = () => JSON.stringify([storedDraft(id), getDraftAttachments(localStorage, id), mentionPicks(id), failedSends(bot)]);
  const before = stored();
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
      if (!box.editor.isEmpty || stored() !== before) return;

      // Closing the sending window can leave the page's original pictures
      // in the editor even though the caption went away on Enter.
      const existing = [...doc.querySelectorAll<HTMLImageElement>("[data-chat-composer-expanded-image] img, [data-chat-composer-resting-images] img")];
      const present = existing.length > 0 && existing.length === images.length && existing.every((img, i) => img.alt === images[i].name);
      if (!present && doc.querySelector("[data-chat-composer-expanded-image], [data-chat-composer-resting-images]")) return;

      const clipboardData = new view.DataTransfer();
      for (const image of images) {
        const picture = pictures.get(image.path);
        if (picture) clipboardData.items.add(new view.File([picture.data], image.name, { type: picture.type }));
      }
      const pasted = present || pictures.size > 0 &&
        !box.dispatchEvent(new view.ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
      const links = files.filter(item => item.kind !== "image" || !present && (!pasted || !pictures.has(item.path)));
      const nodes: object[] = text ? [{ type: "text", text: links.length && !/\s$/.test(text) ? text + " " : text }] : [];
      for (const { name, path } of links) {
        const source = "[" + name.replace(/[\\[\]]/g, "\\$&") + "](" +
          encodeURI(path).replace(/[()&#?]/g, char => "%" + char.charCodeAt(0).toString(16)) + ")";
        nodes.push(...mentionNodes(path, source));
      }
      if (nodes.length && !box.editor.commands.insertContentAt({ from: 1, to: 1 }, nodes)) return;
      for (const send of unsent) forgetFailedComposerSend(id, send.id);
      setDraft(localStorage, id, "");
      discardReplyDraft(id, bot.threadId);
      setDraftAttachments(localStorage, id, []);
    }
  });
}

function cursor(doc: Document) {
  const input = doc.querySelector<Editor>(editor)?.editor;
  if (!input) return;
  const { from, $from, empty } = input.state.selection;
  return { from, empty, text: $from.parent.textBetween(0, $from.parentOffset), commands: input.commands, content: input.state.doc };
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

// The editor can be busy before a picture has a command and after the PC
// has accepted it. A later line belongs to the waiting composer in both cases.
function submitting(doc: Document) {
  return doc.winkSubmitting?.() || doc.querySelector(submit)?.getAttribute("aria-busy") === "true";
}

// The waiting composer replaces these controls. Keep watching the original
// form until it finishes, even if attachment preparation fails before dispatch.
function submissionFinished(doc: Document) {
  return new Promise<void>(resolve => {
    const observer = new MutationObserver(check);
    function finish() {
      observer.disconnect();
      doc.removeEventListener("wink:submitted", check);
      doc.defaultView?.removeEventListener("pagehide", finish);
      resolve();
    }
    function check() {
      if (!submitting(doc)) finish();
    }
    observer.observe(doc.querySelector("[data-chat-composer-form]") ?? doc.body,
      { subtree: true, childList: true, attributeFilter: ["aria-busy"] });
    doc.addEventListener("wink:submitted", check);
    doc.defaultView?.addEventListener("pagehide", finish);
  });
}

function controls(doc: Document, onSend: (event: Event, composing: boolean) => void) {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  // The Enter which commits a syllable can arrive just after compositionend.
  let composing = false;
  let ended = 0;
  doc.addEventListener("compositionstart", () => { composing = true; }, options);
  doc.addEventListener("compositionend", () => {
    composing = false;
    ended = requestAnimationFrame(() => { ended = 0; });
  }, options);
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
    if (event.key === "Enter" && !event.shiftKey && !event.altKey && (event.target as Element).closest?.(editor) &&
        !doc.querySelector("[data-composer-command-drawer]")) {
      onSend(event, composing || !!ended || event.isComposing || event.keyCode === 229 || event.repeat);
    }
    if (event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        !["Tab", "Enter"].includes(event.key) || !(event.target as Element).closest?.(editor)) return;
    if (doc.querySelector(picker + '[aria-selected="true"]')) model(event);
  }, options);
  doc.addEventListener("click", event => {
    const target = event.target as Element;
    if (target.closest?.(submit)) {
      return onSend(event, composing);
    }
    if (target.closest?.(picker)) return model(event);
    if (target.closest?.("[data-composer-mention-chip]")?.textContent?.includes("\u2063@")) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, options);
  return () => {
    controller.abort();
    cancelAnimationFrame(ended);
  };
}

// The compact and expanded layouts share one file input. Its change handler
// clears the selection and adds files just like a drop.
function attachmentSlot(box: Editor | null) {
  const form = box?.closest("form");
  const input = form?.querySelector<HTMLInputElement>(filePicker);
  if (!form || !input || input.disabled || box?.matches('[contenteditable="false"], :disabled, [readonly]')) return null;
  const button = form.querySelector<HTMLButtonElement>("[data-chat-composer-footer] button[data-slot=button]:has(> .lucide-paperclip)");
  if (button) return button.disabled ? null : button.parentElement;
  return form.querySelector<HTMLElement>("[data-chat-composer-resting-controls]");
}

type Menu = { drawer: HTMLElement; query: string };

export function ScreenComposer({ doc, bot, url, phone }: { doc: Document; bot: Bot; url: string; phone: boolean }) {
  const { t } = useI18n();
  const hint = t("composer.placeholderAt", { name: bot.name });
  const attach = t("composer.attach");
  const requestError = t("errors.request");
  useLayoutEffect(() => {
    doc.documentElement.dataset.winkRequestError = requestError;
  }, [doc, requestError]);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [menu, setMenu] = useState<Menu>();

  const { state, dispatch } = useStore();
  const offline = reconnecting(state, bot.threadId);
  const saving = useRef(false);
  const failed = useEffectEvent(() => dispatch({ type: "error", message: t("composer.uploadFailed") }));
  useLayoutEffect(() => {
    if (phone) return keepPageFiles(doc, failed);
  }, [doc, phone]);
  const onSend = useEffectEvent((event: Event, composing: boolean) => {
    const commands = earlierPageCommands(bot.id, bot.threadId);
    const busy = submitting(doc);
    const page = phone ? pageComposer(doc) : undefined;
    if (page?.draft && (page.draft.images.length || offline && page.draft.files.length)) {
      event.stopImmediatePropagation();
      if (composing) return;
      event.preventDefault();
      if (saving.current) return;
      const { store, key, draft } = page;
      const box = doc.querySelector<Editor>(editor)?.editor;
      const text = box?.getText?.({ blockSeparator: "\n" })?.trimEnd() ?? "";
      const sendId = crypto.randomUUID();
      const behind = commands ?? (busy ? holdPageSend(bot.id, bot.threadId, doc.winkMessageId, submissionFinished(doc)) : undefined);
      saving.current = true;
      void holdReload(savePageFiles(key, draft, sendId).then(names => {
        const current = store.getComposerDraft(key);
        if (current?.prompt !== draft.prompt || current.images !== draft.images || current.files !== draft.files) return forgetPictures(sendId);
        let saved = true;
        dispatch({ type: "send", botId: bot.id, threadId: bot.threadId, text, sendId,
          keep: { draftId: botDraftId(bot.id, bot.threadId), text, behind,
            savedPictures: { names, uploaded: false },
            onStorageFailure: () => { saved = false; } } });
        if (!saved) return forgetPictures(sendId);
        box?.commands.clearContent?.();
        store.clearComposerContent(key);
      }, failed))
        .finally(() => { saving.current = false; });
      return;
    }
    if (!offline && !commands && !busy) {
      // Saving the pick and preparing attachments can both outlast the next pick. The page also
      // sends on an Enter that just ended a syllable, so no press may leave an older pick behind.
      doc.winkSendModel = bot.pendingModelSelection ?? bot.modelSelection;
      // The page may already offer Steer while the PC still has our
      // waiting line queued. Keep this Enter behind it until pickup.
      doc.winkSendAfter = unconfirmedSends().some(({ send }) => send.threadId === bot.threadId && send.sending.queued);
      return;
    }
    event.stopImmediatePropagation();
    if (composing) return;
    event.preventDefault();
    takeTypedLine(doc, bot, (text, draftId) => {
      let saved = true;
      const behind = commands ?? (busy ? holdPageSend(bot.id, bot.threadId, doc.winkMessageId, submissionFinished(doc)) : undefined);
      dispatch({ type: "send", botId: bot.id, threadId: bot.threadId, text,
        keep: { draftId, text, behind, onStorageFailure: () => { saved = false; } } });
      return saved;
    });
  });
  useLayoutEffect(() => controls(doc, onSend), [doc]);
  // When the previous send or the link is holding the editor, the next
  // click belongs to the waiting line. Leave Stop and the empty box alone.
  useLayoutEffect(() => {
    const form = doc.querySelector("[data-chat-composer-form]");
    if (!form) return;
    function check() {
      if (!offline && !doc.winkSending && !submitting(doc)) return;
      const button = doc.querySelector<HTMLButtonElement>(submit);
      if (!button?.disabled) return;
      const draft = phone && pageComposer(doc)?.draft;
      if (!doc.querySelector(editor)?.textContent?.trim() && !(draft && (draft.images.length || draft.files.length))) return;
      button.disabled = false;
    }
    const observer = new MutationObserver(check);
    observer.observe(form, { subtree: true, childList: true, characterData: true, attributeFilter: ["disabled", "aria-busy"] });
    check();
    return () => observer.disconnect();
  }, [doc, offline, phone]);
  const folder = projectFolder(bot);
  useLayoutEffect(() => screenRowDrop(doc, bot.id, path => {
    const input = cursor(doc);
    if (!input) return false;
    // A file restored from the saved chat has its full path.
    const fullPath = folderFilePath(folder, path);
    let present = false;
    input.content.descendants(node => {
      if (node.type.name === "composer-mention" && (node.attrs.path === path || node.attrs.path === fullPath)) present = true;
    });
    if (!present) {
      const nodes = mentionNodes(path);
      if (/\S$/.test(input.text)) nodes.unshift({ type: "text", text: " " });
      if (!input.commands.insertContentAt({ from: input.from, to: input.from }, nodes)) return false;
    }
    // The compact message box can hide a second file behind an ellipsis.
    doc.querySelector<HTMLButtonElement>("button[data-chat-composer-transition-prompt]")?.click();
    return true;
  }), [doc, bot.id, folder]);
  useLayoutEffect(() => previousAttachments(doc, bot), [doc, bot.id, bot.threadId]);
  useLayoutEffect(() => {
    const restore = previousDraft(bot);
    let current: Menu | undefined;
    function update() {
      const box = doc.querySelector<Editor>(editor);
      if (box) restore?.(box);
      setSlot(attachmentSlot(box));
      const aria = box?.getAttribute("aria-placeholder");
      if (box && aria && aria !== hint && (pageHints.has(aria) || aria === box.dataset.winkHint)) {
        box.dataset.winkHint = hint;
        box.setAttribute("aria-placeholder", hint);
      }
      const desktop = box?.parentElement?.parentElement?.querySelector<HTMLElement>(".text-placeholder");
      const phone = doc.querySelector<HTMLElement>("[data-chat-composer-transition-prompt].text-placeholder");
      for (const placeholder of [desktop, phone]) {
        if (!placeholder || placeholder.childElementCount || placeholder.textContent === hint) continue;
        if (pageHints.has(placeholder.textContent!) || placeholder.dataset.winkHint === placeholder.textContent) {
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
    observer.observe(doc.body, { childList: true, subtree: true, characterData: true, attributeFilter: ["aria-placeholder", "disabled", "contenteditable", "readonly"] });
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

  return <>
    {slot && !offline && createPortal(
      <button type="button" data-wink-attach="" aria-label={attach} title={attach}
        onClick={event => event.currentTarget.form?.querySelector<HTMLInputElement>(filePicker)?.click()}>
        <Paperclip size={17} />
      </button>, slot)}
    {menu && createPortal(<Mentions key={menu.query} bot={bot} menu={menu} url={url} />, menu.drawer)}
  </>;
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
