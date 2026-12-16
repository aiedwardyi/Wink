import type { FolderEntry } from "../../shared/folders-pane";
import type { Bot } from "@/state/store";

export const ROW_TYPE = "application/x-wink-folder-row";
type Row = { path: string; entry: FolderEntry };
type Attach = (row: Row) => boolean;
let dragged: { botId: string; row: Row } | undefined;
const targets = new Map<string, Attach>();

export function projectFolder(bot: Bot | undefined, threadId = bot?.threadId) {
  const taskFolder = bot?.tasks?.find(task => task.threadId === threadId)?.cwd;
  return taskFolder === undefined ? bot?.cwd ?? bot?.rememberedProjectCwd : taskFolder;
}

export function folderFilePath(folder: string | null | undefined, path: string) {
  return (folder ?? ".").replaceAll("\\", "/").replace(/\/$/, "") + "/" + path;
}

// The phone's Folders sheet covers the chat. Use the same receiver as a drop.
export function addFolderFile(botId: string, row: Row): boolean {
  return !row.entry.dir && (targets.get(botId)?.(row) ?? false);
}

export function startRow(transfer: DataTransfer, botId: string, row: Row) {
  dragged = { botId, row };
  transfer.effectAllowed = "copyMove";
  transfer.setData(ROW_TYPE, row.path);
}

export function endRow() {
  dragged = undefined;
}

export function folderRowDrop(main: HTMLElement, botId: string, cover: (show: boolean) => void, attach: Attach, doc?: Document) {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  let showing = false;
  function hide() {
    if (!showing) return;
    showing = false;
    cover(false);
  }
  function take(event: DragEvent) {
    const transfer = event.dataTransfer;
    if (!transfer?.types.includes(ROW_TYPE) || dragged?.botId !== botId) return;
    event.preventDefault();
    event.stopPropagation();
    const { row } = dragged;
    if (row.entry.dir && (doc || !window.ogb?.getPathForFile)) {
      transfer.dropEffect = "none";
      return;
    }
    transfer.dropEffect = "copy";
    if (event.type === "drop") {
      hide();
      endRow();
      if (transfer.getData(ROW_TYPE) === row.path) attach(row);
    } else if (!showing) {
      showing = true;
      cover(true);
    }
  }
  for (const target of doc ? [main, doc.documentElement] : [main]) {
    target.addEventListener("dragenter", take, options);
    target.addEventListener("dragover", take, options);
    target.addEventListener("dragleave", event => {
      if (!target.contains(event.relatedTarget as Node | null)) hide();
    }, options);
    target.addEventListener("drop", take, options);
  }
  window.addEventListener("dragend", hide, options);
  targets.set(botId, attach);
  return () => {
    if (targets.get(botId) === attach) targets.delete(botId);
    controller.abort();
    hide();
  };
}

export function screenRowDrop(doc: Document, botId: string, attach: (path: string) => boolean) {
  const view = doc.defaultView;
  const main = view?.frameElement?.closest("main");
  if (!view || !main) return;
  // Only the hover goes to the page's file handler. The drop inserts a project mention.
  const cover = (show: boolean) => {
    const start = main.querySelector<HTMLElement>("[data-chat-start]");
    if (start) start.style.opacity = show ? "0" : "";
    const dataTransfer = new view.DataTransfer();
    dataTransfer.items.add(new view.File([], "file"));
    doc.querySelector("[data-chat-workspace-drop-target]")?.dispatchEvent(new view.DragEvent(
      show ? "dragenter" : "dragleave", { bubbles: true, cancelable: true, dataTransfer },
    ));
  };
  return folderRowDrop(main, botId, cover, row => attach(row.path), doc);
}
