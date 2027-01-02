// The dim covers the window, its words only the chat: a side pane may lie over the window's middle.
function besidePane(node: HTMLDivElement | null) {
  const chat = node?.closest("main")?.getBoundingClientRect();
  if (!node || !chat) return;
  node.style.paddingLeft = `${chat.left + 40}px`;
  node.style.paddingRight = `${window.innerWidth - chat.right + 40}px`;
}

export function FileDropOverlay({ label }: { label: string }) {
  return (
    <div ref={besidePane} className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-10">
      <div className="rounded-2xl border-2 border-dashed border-accent/70 bg-panel/90 px-8 py-6 text-[14px] font-medium text-ink shadow-2xl">
        {label}
      </div>
    </div>
  );
}
