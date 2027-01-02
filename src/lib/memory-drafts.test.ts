// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

// each import of a fresh module copy stands in for one browser tab
const tab = async () => {
  vi.resetModules();
  return import("./memory-drafts");
};

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it.each(["network", "gateway", "limit"])("uses plain words when autosave hits %s", async (failure) => {
  vi.useFakeTimers();
  const drafts = await tab();
  const failed = vi.fn();
  drafts.watchMemory("error", { saved: vi.fn(), conflict: vi.fn(), failed });
  drafts.openMemory("error", { text: "old", revision: "r0" }, 1);
  drafts.editMemory("error", "new");
  vi.stubGlobal("fetch", failure === "network"
    ? vi.fn().mockRejectedValue(new TypeError("Load failed"))
    : vi.fn().mockResolvedValue(new Response(failure === "gateway" ? "Bad Gateway" : JSON.stringify({ error: "memory is capped at 256KB - move longer notes into memory/<topic>.md files" }), { status: failure === "gateway" ? 502 : 400 })));
  await drafts.flushMemory("error");
  expect(failed).toHaveBeenCalledWith(failure === "limit" ? "This bot's memory is full, so new notes won't fit. You can move some notes into a separate memory file." : "Can't reach Wink. Check your connection.", false);
  expect(drafts.memoryDraft("error")).toBe("new");
});

it("never sends a save without a base revision", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const drafts = await tab();
  drafts.editMemory("no-read", "new note");
  await drafts.flushMemory("no-read");
  expect(fetch).not.toHaveBeenCalled();
  expect(drafts.memoryDraft("no-read")).toBe("new note");
});

it("keeps another tab's stored draft when this tab's save lands", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const a = await tab();
  const b = await tab();
  a.openMemory("two-tabs", { text: "base", revision: "r0" }, 1);
  b.openMemory("two-tabs", { text: "base", revision: "r0" }, 1);
  let finish: (response: Response) => void = () => undefined;
  vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => (finish = resolve)));
  a.editMemory("two-tabs", "tab A text");
  const flight = a.flushMemory("two-tabs");
  b.editMemory("two-tabs", "tab B text");
  finish(new Response(JSON.stringify({ revision: "r1", truncated: false })));
  await flight;
  expect(a.memoryDraft("two-tabs")).toBeNull();
  expect((await tab()).memoryDraft("two-tabs")).toBe("tab B text");
});

it("does not clear a draft or stall the next edit on a 200 save with an empty body", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const drafts = await tab();
  const saved = vi.fn();
  const failed = vi.fn();
  const conflict = vi.fn();
  drafts.watchMemory("empty-receipt", { saved, failed, conflict });
  drafts.openMemory("empty-receipt", { text: "v0", revision: "r0" }, 1);

  // 1) Empty 200 body + failed reconcile read: keep draft & revision so next edit still flushes
  const requests: { method: string; body?: string }[] = [];
  let mode: "drop-fail" | "drop-saved" | "drop-conflict" | "ok" = "drop-fail";
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    requests.push({ method, body: init?.body ? String(init.body) : undefined });
    if (method === "PUT") {
      if (mode === "ok") return new Response(JSON.stringify({ ok: true, truncated: false, revision: "r2" }));
      return new Response("", { status: 200 });
    }
    if (mode === "drop-fail") throw new TypeError("Load failed");
    if (mode === "drop-saved") return new Response(JSON.stringify({ text: "v1\nv2", truncated: false, revision: "r1" }));
    return new Response(JSON.stringify({ text: "from pc", truncated: false, revision: "r9" }));
  }));

  drafts.editMemory("empty-receipt", "v1");
  await drafts.flushMemory("empty-receipt");
  expect(saved).not.toHaveBeenCalled();
  expect(failed).toHaveBeenCalledTimes(1);
  expect(drafts.memoryDraft("empty-receipt")).toBe("v1");

  // Second edit without refocusing: must send a PUT with baseRevision "r0" and reconcile when GET confirms it landed
  mode = "drop-saved";
  drafts.editMemory("empty-receipt", "v1\nv2");
  await drafts.flushMemory("empty-receipt");
  const secondPut = requests.filter((r) => r.method === "PUT")[1];
  expect(secondPut).toBeTruthy();
  expect(JSON.parse(secondPut!.body!)).toEqual({ text: "v1\nv2", baseRevision: "r0" });
  expect(saved).toHaveBeenCalledWith(false, false);
  expect(drafts.memoryDraft("empty-receipt")).toBeNull();

  // Third edit uses reconciled revision "r1", hits empty 200 body + conflict on GET
  mode = "drop-conflict";
  drafts.editMemory("empty-receipt", "v3");
  await drafts.flushMemory("empty-receipt");
  const thirdPut = requests.filter((r) => r.method === "PUT")[2];
  expect(JSON.parse(thirdPut!.body!)).toEqual({ text: "v3", baseRevision: "r1" });
  expect(conflict).toHaveBeenCalledWith({ text: "from pc", revision: "r9" });
  expect(drafts.memoryDraft("empty-receipt")).toBe("v3");
});
