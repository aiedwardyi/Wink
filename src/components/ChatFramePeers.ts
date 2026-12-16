export const PEER = '[data-timeline-row-kind="sent-message"]';

function mark(row: HTMLElement, id?: string) {
  if (id) {
    if (row.dataset.messageId !== id) row.dataset.messageId = id;
    row.dataset.winkPeer = "";
  } else if (row.hasAttribute("data-wink-peer")) {
    delete row.dataset.messageId;
    delete row.dataset.winkPeer;
  }
}

// Only the server knows which sent items are conversations and which are pictures.
export function preparePeers(doc: Document) {
  for (const row of doc.querySelectorAll<HTMLElement>(PEER)) {
    const key = row.dataset.timelineRowId!;
    const link = doc.winkRows?.get(key);
    mark(row, link?.peer ? key : undefined);
    const answer = row.querySelector<HTMLElement>("blockquote:last-child");
    // An unlinked quote must not inherit its question's reaction target.
    if (answer) mark(answer, link?.reply ? "saved-" + link.reply : link?.peer ? "quote-" + key : undefined);
  }
}

export function actionBody(row: HTMLElement) {
  const parent = row.matches("blockquote") ? row.closest(PEER) : row;
  return parent?.querySelector<HTMLElement>(":scope > div:first-of-type");
}
