import { createElement, type ReactElement } from "react";
import { vi } from "vitest";
import { StoreProvider } from "@/state/store";

type Answer = (url: string, init?: RequestInit) => Promise<Response>;
const BOOT = /^\/api\/(?:bots\?messages=[1-9]|config$|routines$|engine-installs$)/;

/** Setup in the app's real store. The store's own start-up reads never answer, so `answer` sees only what the screens ask for. */
export function stubSetupFetch(answer: Answer) {
  vi.stubGlobal("EventSource", class { onmessage = null; close() {} });
  vi.stubGlobal("requestIdleCallback", () => 1);
  vi.stubGlobal("cancelIdleCallback", () => {});
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => BOOT.test(url) ? new Promise<Response>(() => {})
    : init?.method || init?.redirect ? answer(url, init) : answer(url));
}

export const inStore = (...views: ReactElement[]) => createElement(StoreProvider, null, ...views);
