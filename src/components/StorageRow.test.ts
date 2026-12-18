// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider, persistPreference } from "@/lib/i18n";
import { StorageRow } from "./StorageRow";

const { request, phone } = vi.hoisted(() => ({ request: vi.fn(), phone: { on: false } }));
vi.mock("@/state/store", () => ({ api: request, useStore: () => ({ state: { bots: [{ id: "bot-1", name: "Wink" }] } }) }));
vi.mock("@/lib/use-phone-swipe", () => ({ useIsPhone: () => phone.on }));

const GB = 1024 ** 3;
const idle = { measuring: false, cleaning: false, at: 1, total: 3 * GB, bots: [{ botId: "bot-1", bytes: 2 * GB, folders: 4 }, { botId: null, bytes: GB, folders: 1 }], cleaned: null };
const cleaned = { ...idle, total: GB, bots: [{ botId: "bot-1", bytes: GB, folders: 2 }], cleaned: { at: 2, freed: 2 * GB, removed: 3, kept: [
  { reason: "inUse", count: 1, names: ["live"] },
  { reason: "dirty", count: 1, names: ["edits"] },
  { reason: "unpushed", count: 5, names: ["a", "b", "c"] },
  { reason: "pinned", count: 1, names: ["mine"] },
] } };

beforeEach(() => { request.mockReset().mockResolvedValue(idle); phone.on = false; });
afterEach(() => { localStorage.setItem("omb-locale", "en"); vi.useRealTimers(); });

async function mount() {
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StorageRow))));
  return { host, unmount: () => act(async () => root.unmount()) };
}

it("shows the leftover size per bot and the skip rules on hover", async () => {
  const { host, unmount } = await mount();
  try {
    expect(request).toHaveBeenCalledWith("/api/storage");
    expect(host.textContent).toContain("Leftover bot folders: 3.0 GB");
    expect(host.querySelector("[data-storage-bots]")?.textContent).toBe("Wink 2.0 GB · Other 1.0 GB");
    const info = host.querySelector('[aria-label="What Clean up never deletes"]')!;
    expect(info.getAttribute("title")).toBe("Never deletes a bot's work folder that:\n- a bot is still using\n- has uncommitted changes\n- has commits not pushed to GitHub\n- you pinned or locked\nA bot's scratch folder goes once no bot has used it for a day, even with uncommitted changes.");
  } finally { await unmount(); }
});

it("stays quiet while measuring and asks again until the size is ready", async () => {
  vi.useFakeTimers();
  request.mockResolvedValueOnce({ ...idle, measuring: true, at: null, total: 0, bots: [] });
  const { host, unmount } = await mount();
  try {
    expect(host.textContent).toContain("Measuring…");
    expect(host.querySelector<HTMLButtonElement>("[data-storage-row] > button")!.disabled).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(host.textContent).toContain("Leftover bot folders: 3.0 GB");
  } finally { await unmount(); }
});

it("Clean up runs the shared clean and lists what stayed with its reason", async () => {
  vi.useFakeTimers();
  const answers = [idle, { ...idle, cleaning: true }, { ...idle, cleaning: true }, cleaned];
  request.mockImplementation(async () => answers.shift() ?? cleaned);
  const { host, unmount } = await mount();
  try {
    const button = host.querySelector<HTMLButtonElement>("[data-storage-row] > button")!;
    expect(button.textContent).toBe("Clean up");
    await act(async () => button.click());
    expect(request).toHaveBeenCalledWith("/api/storage/clean", { method: "POST" });
    expect(button.textContent).toBe("Cleaning up…");
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    const status = host.querySelector('[role="status"]')!;
    expect(status.textContent).toContain("Freed 2.0 GB.");
    expect([...status.querySelectorAll("[data-storage-reason]")].map((line) => line.textContent)).toEqual([
      "In use (1): live",
      "Uncommitted changes (1): edits",
      "Not pushed to GitHub (5): a, b, c and 2 more",
      "Pinned or locked (1): mine",
    ]);
  } finally { await unmount(); }
});

it("a tap on the phone opens the skip rules in Korean", async () => {
  phone.on = true;
  persistPreference("ko");
  const { host, unmount } = await mount();
  try {
    const info = host.querySelector<HTMLButtonElement>('[aria-label="정리해도 지우지 않는 것"]')!;
    expect(info.hasAttribute("title")).toBe(false);
    await act(async () => info.click());
    expect(host.querySelector("[data-storage-rules]")?.textContent).toContain("이런 봇 작업 폴더는 지우지 않아요:");
    expect(host.querySelector("[data-storage-row] > button")?.textContent).toBe("정리");
  } finally { await unmount(); }
});

it("a failed Clean up keeps the row and reads the size again", async () => {
  const { host, unmount } = await mount();
  try {
    request.mockRejectedValueOnce(new Error("network"));
    await act(async () => host.querySelector<HTMLButtonElement>("[data-storage-row] > button")!.click());
    expect(request).toHaveBeenCalledTimes(3);
    expect(host.textContent).toContain("Leftover bot folders: 3.0 GB");
    expect(host.querySelector<HTMLButtonElement>("[data-storage-row] > button")!.disabled).toBe(false);
  } finally { await unmount(); }
});

it("a failed read after the first shows the error, not Measuring…, and asks again", async () => {
  vi.useFakeTimers();
  request.mockResolvedValueOnce({ ...idle, measuring: true, at: null, total: 0, bots: [] }).mockRejectedValueOnce(new Error("storage unreachable"));
  const { host, unmount } = await mount();
  try {
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(host.textContent).not.toContain("Measuring…");
    expect(host.textContent).toContain("Couldn't measure leftover bot folders.");
    expect(host.querySelector<HTMLButtonElement>("[data-storage-row] > button")!.disabled).toBe(false);
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(host.textContent).toContain("Leftover bot folders: 3.0 GB");
  } finally { await unmount(); }
});

it("keeps cleanup in progress through a failed poll until the desktop reports it finished", async () => {
  vi.useFakeTimers();
  request.mockResolvedValueOnce({ ...idle, cleaning: true }).mockRejectedValueOnce(new Error("network"));
  const { host, unmount } = await mount();
  try {
    const button = host.querySelector<HTMLButtonElement>("[data-storage-row] > button")!;
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(host.textContent).toContain("Couldn't measure leftover bot folders.");
    await act(async () => button.click());
    expect(request).not.toHaveBeenCalledWith("/api/storage/clean", { method: "POST" });
    expect([button.textContent, button.disabled]).toEqual(["Cleaning up…", true]);
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect([button.textContent, button.disabled]).toEqual(["Clean up", false]);
  } finally { await unmount(); }
});

it("a measure the desktop could not finish shows the error with Clean up", async () => {
  request.mockResolvedValue({ ...idle, at: 1, total: 0, bots: [], failed: true });
  const { host, unmount } = await mount();
  try {
    expect(host.textContent).toContain("Couldn't measure leftover bot folders.");
    const button = host.querySelector<HTMLButtonElement>("[data-storage-row] > button")!;
    expect([button.textContent, button.disabled]).toEqual(["Clean up", false]);
  } finally { await unmount(); }
});

it("renders nothing where the desktop cannot measure", async () => {
  request.mockRejectedValue(new Error("storage unavailable"));
  const { host, unmount } = await mount();
  try { expect(host.innerHTML).toBe(""); } finally { await unmount(); }
});
