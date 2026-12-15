// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { stayInThread } from "./t3-screen";
import { VIBRATION_KEY } from "./phone-swipe";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.removeItem(VIBRATION_KEY);
  document.body.replaceChildren();
});

it("gives phone feedback for a composer send and keeps edits, stop and muted sends quiet", async () => {
  const vibrate = vi.fn();
  vi.stubGlobal("navigator", { vibrate });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width") }));
  const doc = document.body.appendChild(document.createElement("iframe")).contentDocument!;
  doc.body.innerHTML = '<form data-chat-composer-form><div data-testid="composer-editor">note</div><button type="submit">send</button><button type="button" data-chat-composer-transition-actions>stop</button></form>';
  const editor = doc.querySelector("div")!;
  const [send, stop] = doc.querySelectorAll("button");
  const cancel = stayInThread(doc, "chat");
  const paint = () => new Promise(resolve => doc.defaultView!.requestAnimationFrame(resolve));
  const enter = () => editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  send!.onclick = e => { e.preventDefault(); editor.textContent = ""; };
  stop!.click();
  enter();
  await paint();
  expect(vibrate).not.toHaveBeenCalled();
  send!.click();
  await paint();
  expect(vibrate).toHaveBeenCalledExactlyOnceWith(10);
  editor.textContent = "more";
  enter();
  editor.textContent = "";
  await paint();
  expect(vibrate).toHaveBeenCalledTimes(2);
  localStorage.setItem(VIBRATION_KEY, "off");
  editor.textContent = "silent";
  send!.click();
  await paint();
  cancel();
  localStorage.removeItem(VIBRATION_KEY);
  editor.textContent = "after unmount";
  send!.click();
  await paint();
  expect(vibrate).toHaveBeenCalledTimes(2);
});
