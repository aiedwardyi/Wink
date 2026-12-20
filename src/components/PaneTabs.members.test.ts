// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { closeShow, paneTabs, showMedia, useMediaThread, useToolsThread, useWorkersThread } from "@/lib/show-pane";
import { ShowPane } from "./ShowPane";
import { ShowPaneButton } from "./ShowPaneButton";
import { buildPeopleRoster, type WorkerSource } from "./WorkerRows";

it("keeps Members selected when Close all follows the group Alt+W shortcut", async () => {
  const threadId = "group-shortcut";
  const room = { bots: [], people: [], host: "", me: { id: "host", host: true }, working: [] };
  const crew: WorkerSource = {
    name: "Crew", runs: [],
    jobs: { read: () => ({ ...room, lines: [] }), onJump() {} },
    readRoster: () => buildPeopleRoster({ name: "Crew", room, directory: [], instances: [], t: key => key }),
  };
  function Group() {
    return createElement(Fragment, null,
      createElement(ShowPaneButton, { threadId, workers: crew }),
      createElement(ShowPane, {
        source: { threadId, messages: [], hasMore: false }, hidden: false,
        media: useMediaThread() === threadId, workers: useWorkersThread() === threadId, tools: useToolsThread() === threadId,
      }),
    );
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("fetch", async () => new Response(null, { status: 206 }));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const selected = () => host.querySelector("[data-side-panel]")?.getAttribute("data-tab");
  try {
    showMedia(threadId);
    await act(async () => root.render(createElement(Group)));
    // App dispatches this event for Alt+W. Clicking the Members tab sets a different flag.
    await act(async () => { window.dispatchEvent(new Event("orbit:toggle-worker-menu")); });
    expect(selected()).toBe("people");
    await act(async () => {
      host.querySelector('[data-pane-tab="media"]')!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 400, clientY: 120 }),
      );
    });
    const menu = document.querySelectorAll<HTMLButtonElement>('[data-context-action-menu] [role="menuitem"]');
    expect(menu[2]?.textContent).toBe("Close all");
    await act(async () => menu[2]!.click());
    expect(paneTabs(threadId)).toEqual([]);
    expect(selected()).toBe("people");
  } finally {
    await act(async () => root.unmount());
    closeShow();
    host.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});
