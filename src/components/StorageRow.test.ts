// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider, persistPreference } from "@/lib/i18n";
import * as stats from "@/lib/usage-stats";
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
afterEach(() => { vi.restoreAllMocks(); localStorage.setItem("omb-locale", "en"); vi.useRealTimers(); });

async function mount(props?: { reveal?: boolean }) {
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StorageRow, props))));
  return { host, unmount: () => act(async () => root.unmount()) };
}

it("shows the leftover size per bot and the skip rules on hover", async () => {
  const { host, unmount } = await mount();
  try {
    expect(request).toHaveBeenCalledWith("/api/storage");
    expect(host.textContent).toContain("Clean up frees 3.0 GB");
    expect(host.querySelector("[data-storage-bots]")?.textContent).toBe("Wink 2.0 GB · Other 1.0 GB");
    const info = host.querySelector('[aria-label="What Clean up never deletes"]')!;
    expect(info.getAttribute("title")).toBe("Always keeps:\n- folders in use\n- unsaved work\n- anything you pinned\n- all branches\n\nScratch folders go after a day unused.");
  } finally { await unmount(); }
});

it("shows Nothing to clean and disables Clean up after measuring zero bytes", async () => {
  request.mockResolvedValue({ ...idle, total: 0, bots: [{ botId: "bot-1", bytes: 0, folders: 1 }] });
  const { host, unmount } = await mount();
  try {
    expect(host.textContent).toContain("Nothing to clean");
    expect(host.textContent).not.toContain("0 B");
    const button = host.querySelector<HTMLButtonElement>("[data-storage-row] > button")!;
    expect([button.textContent, button.disabled]).toEqual(["Clean up", true]);
    await act(async () => button.click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  } finally { await unmount(); }
});

it("stays quiet while measuring and asks again until the size is ready", async () => {
  vi.useFakeTimers();
  request.mockResolvedValueOnce({ ...idle, measuring: true, at: null, total: 0, bots: [] });
  const { host, unmount } = await mount();
  try {
    expect(host.textContent).toContain("Measuring…");
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(host.textContent).toContain("Clean up frees 3.0 GB");
  } finally { await unmount(); }
});

const confirmClean = () => act(async () => document.querySelector<HTMLButtonElement>('[role="dialog"] button:last-child')!.click());

it("asks before cleaning on the phone and leaves the folders alone on Cancel", async () => {
  const result = vi.fn();
  const press = vi.spyOn(stats, "trackButton").mockReturnValue(result);
  phone.on = true;
  const { host, unmount } = await mount();
  try {
    await act(async () => host.querySelector<HTMLButtonElement>("[data-storage-row] > button")!.click());
    expect(request).not.toHaveBeenCalledWith("/api/storage/clean", expect.objectContaining({ method: "POST" }));
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector("h2")?.textContent).toBe("Free up 3.0 GB?");
    expect(dialog.querySelector("p")?.textContent).toBe("Removes finished bot folders. This can't be undone.");
    const cancel = dialog.querySelector("button")!;
    expect(cancel.textContent).toBe("Cancel");
    await act(async () => cancel.click());
    expect(press).toHaveBeenCalledExactlyOnceWith("clean-up");
    expect(result).toHaveBeenCalledWith("cancelled");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  } finally { await unmount(); }
});

it("keeps a late cleanup result on the confirmed press after a second prompt is cancelled", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const first = vi.fn(), second = vi.fn();
  const press = vi.spyOn(stats, "trackButton").mockReturnValueOnce(first).mockReturnValueOnce(second);
  const { host, unmount } = await mount();
  try {
    let finish!: (report: typeof cleaned) => void;
    request.mockReturnValueOnce(new Promise<typeof cleaned>((resolve) => { finish = resolve; }));
    const open = host.querySelector<HTMLButtonElement>("[data-storage-row] > button")!;
    await act(async () => open.click());
    await confirmClean();
    await act(async () => open.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[role="dialog"] button')!.click());
    expect(press).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledWith("cancelled");
    expect(request.mock.calls.filter(([url]) => url === "/api/storage/clean")).toHaveLength(1);
    await act(async () => finish(cleaned));
    expect([first.mock.calls, second.mock.calls]).toEqual([[["ok"]], [["cancelled"]]]);
  } finally { await unmount(); vi.unstubAllGlobals(); }
});

it("Clean up stays pressable while the first measure runs", async () => {
  request.mockResolvedValueOnce({ ...idle, measuring: true, at: null, total: 0, bots: [] }).mockResolvedValueOnce({ ...idle, cleaning: true });
  const { host, unmount } = await mount();
  try {
    const button = host.querySelector<HTMLButtonElement>("[data-storage-row] > button")!;
    expect([button.textContent, button.disabled]).toEqual(["Clean up", false]);
    await act(async () => button.click());
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe("Clean up old bot work?");
    expect(document.querySelector('[role="dialog"] p')?.textContent).toBe("Removes finished bot folders. This can't be undone.");
    await confirmClean();
    expect(request).toHaveBeenCalledWith("/api/storage/clean", expect.objectContaining({ method: "POST" }));
  } finally { await unmount(); }
});

it("a later measure keeps showing the last total and Clean up", async () => {
  vi.useFakeTimers();
  request.mockResolvedValueOnce({ ...idle, measuring: true }).mockResolvedValueOnce({ ...idle, total: 4 * GB });
  const { host, unmount } = await mount();
  try {
    expect(host.textContent).not.toContain("Measuring…");
    expect(host.textContent).toContain("Clean up frees 3.0 GB");
    expect(host.querySelector("[data-storage-bots]")?.textContent).toBe("Wink 2.0 GB · Other 1.0 GB");
    expect(host.querySelector<HTMLButtonElement>("[data-storage-row] > button")!.disabled).toBe(false);
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(host.textContent).toContain("Clean up frees 4.0 GB");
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
    expect(request).toHaveBeenCalledTimes(1);
    await confirmClean();
    expect(request.mock.calls.filter(([url]) => url === "/api/storage/clean")).toEqual([["/api/storage/clean", { method: "POST", body: JSON.stringify({ at: idle.at }) }]]);
    expect(button.textContent).toBe("Cleaning up…");
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    const status = host.querySelector('[role="status"]')!;
    expect(status.textContent).toContain("Freed 2.0 GB.");
    expect([...status.querySelectorAll("[data-storage-reason]")].map((line) => line.textContent)).toEqual([
      "In use (1): live",
      "Uncommitted changes (1): edits",
      "Not saved on a branch (5): a, b, c and 2 more",
      "Pinned or locked (1): mine",
    ]);
  } finally { await unmount(); }
});

it("shows Nothing to clean above the kept list when cleanup frees no space", async () => {
  request.mockResolvedValue({ ...idle, cleaned: { ...cleaned.cleaned, freed: 0, removed: 0 } });
  const { host, unmount } = await mount();
  try {
    const status = host.querySelector('[role="status"]')!;
    expect(status.firstElementChild?.textContent).toBe("Nothing to clean");
    expect(host.textContent).not.toContain("0 B");
    expect(status.querySelectorAll("[data-storage-reason]")).toHaveLength(4);
    expect(host.querySelector<HTMLButtonElement>("[data-storage-row] > button")!.disabled).toBe(false);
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
    expect(host.querySelector("[data-storage-rules]")?.textContent?.split("\n")).toEqual([
      "항상 남겨요:",
      "- 쓰고 있는 폴더",
      "- 저장 안 한 작업",
      "- 직접 고정한 것",
      "- 모든 브랜치",
      "",
      "스크래치 폴더는 하루 동안 안 쓰면 지워요.",
    ]);
    expect(host.querySelector("[data-storage-row] > button")?.textContent).toBe("정리");
    request.mockResolvedValue(cleaned);
    await act(async () => host.querySelector<HTMLButtonElement>("[data-storage-row] > button")!.click());
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe("3.0 GB 비울까요?");
    expect(document.querySelector('[role="dialog"] p')?.textContent).toBe("봇이 작업을 마친 폴더를 지워요. 되돌릴 수 없어요.");
    await confirmClean();
    expect(host.textContent).toContain("브랜치에 저장 안 됨");
  } finally { await unmount(); }
});

it("a failed Clean up keeps the row and reads the size again", async () => {
  const { host, unmount } = await mount();
  try {
    request.mockRejectedValueOnce(new Error("network"));
    await act(async () => host.querySelector<HTMLButtonElement>("[data-storage-row] > button")!.click());
    await confirmClean();
    expect(request).toHaveBeenCalledTimes(3);
    expect(host.textContent).toContain("Clean up frees 3.0 GB");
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
    expect(host.textContent).toContain("Clean up frees 3.0 GB");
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
    expect(request).not.toHaveBeenCalledWith("/api/storage/clean", expect.objectContaining({ method: "POST" }));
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

it("shows the gold Getting big line beside Clean up when leftover work passes 20 GB", async () => {
  request.mockResolvedValue({ ...idle, total: 42 * GB, drive: { free: 200 * GB, total: 500 * GB } });
  const { host, unmount } = await mount();
  try {
    const note = host.querySelector("[data-storage-warning]");
    expect(note?.getAttribute("data-storage-warning")).toBe("big");
    expect(note?.textContent).toBe("Getting big");
    expect(host.querySelector("[data-storage-row] > button")?.textContent).toBe("Clean up");
  } finally { await unmount(); }

  persistPreference("ko");
  const ko = await mount();
  try {
    expect(ko.host.querySelector("[data-storage-warning]")?.textContent).toBe("커지고 있어요");
  } finally { await ko.unmount(); }
});

it("shows the gold almost-full line beside Clean up when the drive drops under 10% free", async () => {
  request.mockResolvedValue({ ...idle, total: 42 * GB, drive: { free: 18 * GB, total: 500 * GB } });
  const { host, unmount } = await mount();
  try {
    const note = host.querySelector("[data-storage-warning]");
    expect(note?.getAttribute("data-storage-warning")).toBe("full");
    expect(note?.textContent).toBe("Only 18 GB left on this PC");
    expect(host.querySelector("[data-storage-row] > button")?.textContent).toBe("Clean up");
  } finally { await unmount(); }
});

it("hides the gold line below the thresholds and while cleaning", async () => {
  request.mockResolvedValue({ ...idle, total: 20 * GB, drive: { free: 50 * GB, total: 500 * GB } });
  const normal = await mount();
  try {
    expect(normal.host.querySelector("[data-storage-warning]")).toBeNull();
  } finally { await normal.unmount(); }

  request.mockResolvedValue({ ...idle, total: 42 * GB, cleaning: true, drive: { free: 18 * GB, total: 500 * GB } });
  const busy = await mount();
  try {
    expect(busy.host.querySelector("[data-storage-warning]")).toBeNull();
  } finally { await busy.unmount(); }
});

const drive = { free: 89 * GB, total: 953 * GB };
it.each([
  ["next to the warning chip", { ...idle, drive }],
  ["with nothing to clean", { ...idle, total: 0, bots: [], drive }],
  ["while it measures", { ...idle, measuring: true, at: null, total: 0, bots: [], drive }],
  ["while it cleans", { ...idle, cleaning: true, drive }],
  ["after a failed measure", { ...idle, failed: true, drive }],
])("shows the drive's free space first under the title %s", async (_when, report) => {
  request.mockResolvedValue(report);
  const { host, unmount } = await mount();
  try {
    const line = host.querySelector("[data-storage-free]");
    expect(line?.textContent).toBe("89 GB free of 953 GB");
    expect(line?.previousElementSibling?.textContent).toBe("Storage");
  } finally { await unmount(); }
});

it("says the free space in Korean and leaves the line out for a desktop that sends no drive", async () => {
  persistPreference("ko");
  request.mockResolvedValue({ ...idle, drive });
  const ko = await mount();
  try { expect(ko.host.querySelector("[data-storage-free]")?.textContent).toBe("953 GB 중 89 GB 남았어요"); } finally { await ko.unmount(); }
  for (const older of [idle, { ...idle, drive: null }]) {
    request.mockResolvedValue(older);
    const { host, unmount } = await mount();
    try { expect(host.querySelector("[data-storage-free]")).toBeNull(); } finally { await unmount(); }
  }
});

it("shows the new free space after a Clean up", async () => {
  request.mockResolvedValueOnce({ ...idle, drive }).mockResolvedValueOnce({ ...idle, cleaning: true, drive }).mockResolvedValue({ ...cleaned, drive: { ...drive, free: 91 * GB } });
  const { host, unmount } = await mount();
  try {
    await act(async () => host.querySelector<HTMLButtonElement>("[data-storage-row] > button")!.click());
    await confirmClean();
    expect(host.querySelector("[data-storage-free]")?.textContent).toBe("91 GB free of 953 GB");
  } finally { await unmount(); }
});

it("scrolls the Storage row into view when opened with reveal", async () => {
  const scrolled: Element[] = [];
  const spy = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { scrolled.push(this); });
  const { unmount } = await mount({ reveal: true });
  try {
    expect(scrolled.some((el) => el.querySelector("[data-storage-row]") !== null)).toBe(true);
  } finally {
    spy.mockRestore();
    await unmount();
  }
});
