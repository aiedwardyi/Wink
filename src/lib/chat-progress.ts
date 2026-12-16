import { messageList } from "./screen-timeline";

const message = "[data-message-role][data-message-id]";
const working = '[data-timeline-row-kind="working"]';

// Selection endpoints belong to text nodes that the list can replace on completion.
function endpoint(node: Node | null, offset: number) {
  const row = (node?.nodeType === Node.ELEMENT_NODE ? node as Element : node?.parentElement)?.closest<HTMLElement>(message);
  if (!node || !row) return;
  const range = row.ownerDocument.createRange();
  range.selectNodeContents(row);
  range.setEnd(node, offset);
  return { row, offset: range.toString().length };
}

function locate(list: HTMLElement, original: HTMLElement) {
  return [...list.querySelectorAll<HTMLElement>(message)].find(row => row.dataset.messageId === original.dataset.messageId);
}

function resolve(list: HTMLElement, point: NonNullable<ReturnType<typeof endpoint>>) {
  const row = locate(list, point.row);
  if (!row) return;
  if (point.row.hasAttribute("data-select-mode")) row.setAttribute("data-select-mode", "");
  const words = list.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  let offset = point.offset;
  while (words.nextNode()) {
    const size = words.currentNode.textContent!.length;
    if (offset <= size) return { node: words.currentNode, offset };
    offset -= size;
  }
}

export function progressFolds(doc: Document, signal: AbortSignal) {
  let restore: ((button: HTMLButtonElement) => void) | undefined;
  let frame = 0;
  const cancel = () => cancelAnimationFrame(frame);
  signal.addEventListener("abort", cancel, { once: true });
  for (const event of ["wheel", "pointerdown", "keydown"]) doc.addEventListener(event, cancel, { capture: true, signal });

  function remember(event: Event) {
    const list = messageList(doc);
    if (!list || (event.type === "scroll" && event.target !== list) || !list.querySelector(working)) return;
    restore = undefined;
    const selection = doc.getSelection();
    const start = selection && !selection.isCollapsed && endpoint(selection.anchorNode, selection.anchorOffset);
    const end = selection && !selection.isCollapsed && endpoint(selection.focusNode, selection.focusOffset);
    let anchor = start && end ? start.row : undefined;
    if (!anchor && list.scrollHeight - list.clientHeight - list.scrollTop > 1) {
      const top = list.getBoundingClientRect().top;
      let first = Infinity;
      for (const row of list.querySelectorAll<HTMLElement>(message)) {
        const rect = row.getBoundingClientRect();
        if (rect.bottom > top && rect.top < first) {
          anchor = row;
          first = rect.top;
        }
      }
    }
    if (!anchor) return;
    const original = anchor;
    const y = original.getBoundingClientRect().top;
    restore = button => {
      // Open the native summary only if it took away the passage being read.
      if (original.isConnected && !(end && !end.row.isConnected)) return;
      button.click();
      let attempts = 0;
      let restored = false;
      const align = () => {
        if (signal.aborted || !list.isConnected) return;
        const row = locate(list, original);
        if (row) {
          if (selection && start && end && !restored) {
            const a = resolve(list, start);
            const b = resolve(list, end);
            if (a && b) {
              selection.setBaseAndExtent(a.node, a.offset, b.node, b.offset);
              restored = true;
            }
          }
          list.scrollTop += row.getBoundingClientRect().top - y;
        }
        if (++attempts < 12) frame = requestAnimationFrame(align);
      };
      frame = requestAnimationFrame(align);
    };
  }
  doc.addEventListener("selectionchange", remember, { signal });
  doc.addEventListener("scroll", remember, { capture: true, signal });

  return (el: Element) => {
    const id = el.getAttribute("data-timeline-row-id")?.split(":steer:")[0];
    const progress = !!id && !!doc.winkRows?.get(id)?.progress;
    const added = progress && !el.hasAttribute("data-progress-messages");
    el.toggleAttribute("data-progress-messages", progress);
    if (!added || !restore || doc.querySelector(working)) return;
    const button = el.querySelector<HTMLButtonElement>('button[aria-expanded="false"]');
    if (!button) return;
    restore(button);
    restore = undefined;
  };
}
