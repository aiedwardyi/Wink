import { askStartOffer } from "@/components/ImportMemoryCard";
import { readyScene } from "@/components/ChatScene";
import { StartCardView } from "@/components/first-card-view";

const free = () => new Promise<void>((done) => {
  if (window.requestIdleCallback) window.requestIdleCallback(() => done());
  else done();
});

/** Gets the background and the start page ready while a new person's first sheet stands, so their first chat opens whole. `left`: that chat is there, it has made its own.
 * The answer is for the press: it waits until the start page can stand, and without an answer in 3 s the chat opens without one. */
export function readyFirstChat(left: AbortSignal): () => Promise<void> {
  let press = () => {};
  const pressed = new Promise<void>((done) => { press = done; });
  const page = async () => {
    if (!await askStartOffer(AbortSignal.timeout(3000))) return;
    await StartCardView.preload();
    const { readyGlass } = await import("@/scenes/start-page/stage");
    await Promise.race([free(), pressed]);
    if (!left.aborted) readyGlass();
  };
  const background = async (after: Promise<void>) => {
    const rest = await readyScene();
    await after;
    await free();
    if (!left.aborted) rest?.();
  };
  const stands = page().catch(() => {});
  void background(stands).catch(() => {});
  return () => {
    press();
    return stands;
  };
}
