import { rampStream, revealStream, type StreamRamp } from "./turn-stage";

// A highlight leaves the virtual list, Markdown and selection on the original text.
export function chatTyping(doc: Document) {
  const view = doc.defaultView;
  if (!view?.CSS?.highlights || !view.Highlight || view.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  const { CSS, Highlight } = view;
  const range = doc.createRange();
  let body: Element | null = null;
  let messageId: string | undefined;
  let text = "";
  let ramps: StreamRamp[] = [];
  let frame = 0;

  function draw() {
    frame = 0;
    const next = revealStream(text, ramps, performance.now());
    ramps = next.ramps;
    if (body?.isConnected && next.rest) {
      const words = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      let skip = next.shown.length;
      while (words.nextNode()) {
        const node = words.currentNode;
        const size = node.nodeValue!.length;
        if (skip < size) {
          range.selectNodeContents(body);
          range.setStart(node, skip);
          CSS.highlights.set("wink-typing", new Highlight(range));
          frame = requestAnimationFrame(draw);
          return;
        }
        skip -= size;
      }
    }
    CSS.highlights.delete("wink-typing");
  }

  const observer = new MutationObserver(() => {
    const working = doc.querySelector('[data-timeline-row-kind="working"]');
    if (!working) return;
    const reply = [...doc.querySelectorAll('[data-message-role="assistant"] [data-assistant-citation-source]')].at(-1);
    if (!reply || !(working.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING)) return;
    const value = reply.textContent ?? "";
    const id = reply.closest<HTMLElement>("[data-message-id]")?.dataset.messageId;
    if (body === reply && messageId === id && text === value) return;
    const now = performance.now();
    const same = id ? id === messageId : body === reply;
    if (!same || !value.startsWith(text)) {
      // The finished Markdown can add paragraph breaks inside text already read.
      const visible = same ? revealStream(text, ramps, now).shown : "";
      let keep = visible.replaceAll("\n", "").length;
      for (let i = 0; i < keep && i < value.length; i++) {
        if (value[i] === "\n") keep++;
      }
      ramps = [];
      text = value.slice(0, keep);
    }
    body = reply;
    messageId = id;
    const shown = revealStream(text, ramps, now).shown.length;
    ramps = rampStream(ramps, value.length - text.length, value.length - shown, shown, now);
    text = value;
    cancelAnimationFrame(frame);
    draw();
  });
  observer.observe(doc.body, { childList: true, characterData: true, subtree: true });
  return () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
    CSS.highlights.delete("wink-typing");
  };
}
