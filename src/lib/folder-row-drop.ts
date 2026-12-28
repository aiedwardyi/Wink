import type { FolderEntry } from "../../shared/folders-pane";
import type { Bot } from "@/state/store";

export const ROW_TYPE = "application/x-wink-folder-row";
type Row = { path: string; entry: FolderEntry };
type Attach = (row: Row) => boolean;
let dragged: { botId: string; row: Row; target?: Attach } | undefined;
const targets = new Map<string, Attach>();

export function projectFolder(bot: Bot | undefined, threadId = bot?.threadId) {
  const taskFolder = bot?.tasks?.find(task => task.threadId === threadId)?.cwd;
  return taskFolder === undefined ? bot?.cwd ?? bot?.rememberedProjectCwd : taskFolder;
}

export function chatFolder(bot: Bot) {
  const pinned = bot.tasks?.find((task) => task.threadId === bot.threadId)?.cwd;
  return (pinned === undefined ? bot.cwd : pinned) ?? bot.workspaceDir;
}

export function folderFilePath(folder: string | null | undefined, path: string) {
  return (folder ?? ".").replaceAll("\\", "/").replace(/\/$/, "") + "/" + path;
}

// The phone's Folders sheet covers the chat. Use the same receiver as a drop.
export function addFolderFile(botId: string, row: Row): boolean {
  return !row.entry.dir && (targets.get(botId)?.(row) ?? false);
}

export function startRow(transfer: DataTransfer, botId: string, row: Row) {
  dragged = { botId, row, target: targets.get(botId) };
  transfer.effectAllowed = "copyMove";
  transfer.setData(ROW_TYPE, row.path);
}

export function endRow() {
  dragged = undefined;
}

export function folderRowDrop(main: HTMLElement, botId: string, cover: (show: boolean) => void, attach: Attach, onDrop?: () => void) {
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
    if (!transfer?.types.includes(ROW_TYPE) || dragged?.botId !== botId || dragged.target !== attach) return;
    event.preventDefault();
    event.stopPropagation();
    const { row } = dragged;
    if (row.entry.dir && !window.ogb?.getPathForFile) {
      transfer.dropEffect = "none";
      return;
    }
    transfer.dropEffect = "copy";
    if (event.type === "drop") {
      hide();
      endRow();
      if (transfer.getData(ROW_TYPE) === row.path && attach(row)) onDrop?.();
    } else if (!showing) {
      showing = true;
      cover(true);
    }
  }
  main.addEventListener("dragenter", take, options);
  main.addEventListener("dragover", take, options);
  main.addEventListener("dragleave", event => {
    if (!main.contains(event.relatedTarget as Node | null)) hide();
  }, options);
  main.addEventListener("drop", take, options);
  window.addEventListener("dragend", hide, options);
  targets.set(botId, attach);
  return () => {
    if (targets.get(botId) === attach) targets.delete(botId);
    controller.abort();
    hide();
  };
}
