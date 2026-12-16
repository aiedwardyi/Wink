import type { FolderEntry } from "../../shared/folders-pane";

export const ROW_TYPE = "application/x-wink-folder-row";
type Row = { path: string; entry: FolderEntry };
let dragged: { botId: string; row: Row } | undefined;

export function startRow(transfer: DataTransfer, botId: string, row: Row) {
  dragged = { botId, row };
  transfer.effectAllowed = "copyMove";
  transfer.setData(ROW_TYPE, row.path);
}

export function endRow() {
  dragged = undefined;
}

export function folderRowDrop(main: HTMLElement, botId: string, cover: (show: boolean) => void, attach: (row: Row) => void, doc?: Document) {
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
  return () => { controller.abort(); hide(); };
}

export function screenRowDrop(doc: Document, botId: string, attach: (path: string) => void) {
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
