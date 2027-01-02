import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
const origin = "https://abcdefghijklmnop.wink.test";
const chat = "/?bot=bot1&thread=thread1";

function worker(windows, fetch) {
  const events = {};
  const showNotification = vi.fn(async () => {});
  const openWindow = vi.fn(async () => {});
  const self = {
    location: new URL(origin),
    addEventListener: (type, handle) => { events[type] = handle; },
    registration: { showNotification },
    clients: { matchAll: async () => windows, openWindow },
  };
  const caches = { match: async () => undefined, open: async () => ({ match: async () => undefined }) };
  runInNewContext(source, { self, caches, fetch, URL, Request, Response });
  const fire = (type, event) => {
    const waits = [];
    events[type]({ ...event, waitUntil: (task) => waits.push(task) });
    return Promise.all(waits);
  };
  return { fire, showNotification, openWindow };
}

describe("a tap on an alert", () => {
  it("opens the chat when the only window on the PC's origin is a guest page", async () => {
    const guest = { url: origin + "/guest", focus: vi.fn(async () => {}), postMessage: vi.fn() };
    const sw = worker([guest]);
    await sw.fire("notificationclick", { notification: { data: { url: chat }, close() {} } });
    expect({ guest: guest.postMessage.mock.calls.length, opened: sw.openWindow.mock.calls.map(([url]) => new URL(url).searchParams.get("thread")) })
      .toEqual({ guest: 0, opened: ["thread1"] });
  });
});
