import type { Message } from "@/state/store-types";
import { showWorkers } from "./show-pane";

const row = '[data-v2-item-type="subagent"]';

function launchTitle(title: string) {
  const name = title.replace(/^Subagent:\s*/i, "");
  if (!name.startsWith("/root/")) return name;
  const leaf = name.split("/").filter(Boolean).at(-1);
  return leaf?.replace(/[_\s]+/g, " ").trim().replace(/(^|\s)\S/gu, letter => letter.toUpperCase()) || name;
}

// The embedded timeline virtualizes its rows and the parent page omits child
// destinations. Only attach actions for launches also present in this chat.
export function helperLinks(doc: Document, threadId: string, messages: Message[], history?: Message[]) {
  const helpers = new Map<string, string>();
  for (const { helper } of [...history ?? [], ...messages]) {
    if (helper?.childThreadId) helpers.set(helper.childThreadId, launchTitle(helper.title));
  }
  const view = doc.defaultView;
  if (!view || !helpers.size) return;
  const links = new Map([...helpers.keys()].map(id => [encodeURIComponent(id), id]));
  const launches = [...helpers];
  const targets = new Map<HTMLElement, string>();
  function refresh() {
    const titles = new Map<string, HTMLElement[]>();
    for (const node of doc.querySelectorAll<HTMLElement>(row)) {
      const title = node.querySelector("span.truncate")?.textContent?.trim().slice(0, 120);
      if (title) titles.set(title, [...titles.get(title) ?? [], node]);
    }
    targets.clear();
    for (const [title, nodes] of titles) {
      const ids = launches.filter(([, name]) => name === title);
      nodes.forEach((node, i) => {
        // A collapsed turn can hide another helper of the same name. A
        // delegated group is keyed by its first turn item, in launch order.
        const group = node.closest<HTMLElement>("[data-timeline-row-id]");
        const first = group?.dataset.timelineRowId?.replace(/^turn-item:/, "thread:");
        const start = first ? launches.findIndex(([id]) => id === first) : -1;
        const offset = start >= 0 && group ? [...group.querySelectorAll(row)].indexOf(node) : -1;
        const match = offset >= 0 ? launches[start + offset] : undefined;
        const id = match?.[1] === title ? match[0] : ids.length === nodes.length ? ids[i][0] : null;
        if (!id) return;
        targets.set(node, id);
        node.tabIndex = 0;
        node.setAttribute("role", "button");
        node.style.cursor = "pointer";
      });
    }
  }
  function open(event: MouseEvent | KeyboardEvent) {
    if ("key" in event && event.key !== "Enter" && event.key !== " ") return;
    const target = event.target;
    if (!view || !(target instanceof view.Element)) return;
    const link = target.closest<HTMLAnchorElement>("a[data-markdown-copy][href]");
    const item = target.closest<HTMLElement>(row);
    if (!link && !item) return;
    if (item && !targets.has(item)) refresh();
    const child = item ? targets.get(item) : links.get(link?.pathname.split("/").at(-1) ?? "");
    if (!child) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    showWorkers(threadId, child);
  }
  refresh();
  const observer = new MutationObserver(changes => {
    if (changes.some(change => change.target.parentElement?.closest(row) ||
      [...change.addedNodes].some(node => node instanceof view.Element && (node.matches(row) || node.querySelector(row))))) refresh();
  });
  observer.observe(doc.body, { childList: true, subtree: true, characterData: true });
  view.addEventListener("click", open, true);
  view.addEventListener("keydown", open, true);
  return () => {
    observer.disconnect();
    view.removeEventListener("click", open, true);
    view.removeEventListener("keydown", open, true);
  };
}
