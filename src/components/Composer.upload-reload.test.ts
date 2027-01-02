// @vitest-environment happy-dom
import { createHash } from "node:crypto";
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { dropUpload, uploadJobs } from "@/lib/big-upload";
import { fileAttachment, uploadAttachment } from "@/lib/composer-attachments";
import { getDraftAttachments, setDraftAttachments, unconfirmedSends } from "@/lib/drafts";
import { onHoldReleased, reloadHeld } from "@/lib/reload-hold";
import { StoreProvider, useStoreSelect, type Bot } from "@/state/store";

import { Composer } from "./Composer";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  constructor() {
    FakeEventSource.last = this;
  }
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
}

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  for (const id of uploadJobs().keys()) dropUpload(id);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mountComposer(props: Parameters<typeof Composer>[0] = {}) {
  let answer!: () => void;
  const uploaded = new Promise<void>((resolve) => (answer = resolve));
  let ready!: () => void;
  const engineReady = new Promise<void>((resolve) => (ready = resolve));
  function Engines() {
    const known = useStoreSelect((state) => state.instances.some((instance) => instance.instanceId === props.bot?.modelSelection.instanceId));
    useEffect(() => { if (known) ready(); }, [known]);
    return null;
  }
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/instances") return Response.json({ instances: [{ instanceId: "inst", capabilities: { images: true } }] });
    if (!String(url).includes("/api/attachments")) return Response.json({ error: "not in this test" }, { status: 404 });
    await Promise.race([uploaded, new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))]);
    return Response.json({ path: "/tmp/shot.png", mime: "image/png", bytes: 3 });
  });
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", fetch);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Engines), createElement(Composer, props))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  const uploads = () => fetch.mock.calls.filter(([url]) => String(url).includes("/api/attachments")).length;
  const signals = () => fetch.mock.calls.flatMap(([url, init]) => String(url).includes("/api/attachments") ? [init?.signal] : []);
  return { host, answer, uploads, signals, engineReady };
}

const image = () => new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });

function dropImage() {
  const event = new Event("drop", { cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files: [image()] } });
  window.dispatchEvent(event);
}

const intakes: Array<[string, (host: HTMLElement) => void]> = [
  ["paste", (host) => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { files: [image()], getData: () => "" } });
    host.querySelector("textarea")!.dispatchEvent(event);
  }],
  ["pick", (host) => {
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [image()], configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }],
  ["drop", dropImage],
];

describe("update reload during an upload", () => {
  it.each(intakes)("%s holds the reload until the chip is in the draft", async (_name, intake) => {
    const { host, answer, uploads } = await mountComposer();
    await act(async () => intake(host));
    await vi.waitFor(() => expect(uploads()).toBe(1));
    expect(reloadHeld()).toBe(true);
    let draftAtRelease: string | null = null;
    const stop = onHoldReleased(() => {
      draftAtRelease = localStorage.getItem("omb-draft-attachments");
    });
    await act(async () => answer());
    await vi.waitFor(() => expect(reloadHeld()).toBe(false));
    stop();
    expect(draftAtRelease).toContain("/tmp/shot.png");
    expect(host.querySelector('[aria-label="Remove image"]')).not.toBeNull();
  });
});

describe("picture still uploading", () => {
  const draft = () => getDraftAttachments(localStorage, "bot::");

  it("focuses the composer on drop and leaves later keyboard navigation alone", async () => {
    const { host, answer, uploads } = await mountComposer();
    const row = host.appendChild(document.createElement("aside")).appendChild(document.createElement("button"));
    row.focus();
    await act(async () => {
      dropImage();
      expect(document.activeElement).toBe(host.querySelector("textarea"));
      row.focus();
    });
    await vi.waitFor(() => expect(uploads()).toBe(1));
    await act(async () => answer());
    await vi.waitFor(() => expect(draft()).toEqual([expect.objectContaining({ path: "/tmp/shot.png" })]));
    expect(document.activeElement).toBe(row);
  });

  it.each(intakes)("%s shows its chip at once and Send waits for it", async (_name, intake) => {
    const { host, answer, uploads } = await mountComposer();
    const box = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "look at this");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => intake(host));
    await vi.waitFor(() => expect(uploads()).toBe(1));
    expect(host.querySelector<HTMLButtonElement>('button[title="Send after the upload finishes"]')?.disabled).toBe(true);
    await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true })));
    expect(box.value).toBe("look at this");
    await act(async () => answer());
    await vi.waitFor(() => expect(draft()).toEqual([expect.objectContaining({ kind: "image", path: "/tmp/shot.png" })]));
    expect(host.querySelector('[aria-label="Remove image"]')).not.toBeNull();
  });

  it("keeps its chip when the chat is left mid-upload", async () => {
    const { host, answer, uploads } = await mountComposer();
    await act(async () => intakes[0]![1](host));
    await vi.waitFor(() => expect(uploads()).toBe(1));
    await unmount?.();
    unmount = null;
    await act(async () => answer());
    await vi.waitFor(() => expect(draft()).toEqual([expect.objectContaining({ kind: "image", path: "/tmp/shot.png" })]));
  });

  it("stops its request and frees the upload line when its chip is removed", async () => {
    const { host, uploads, signals } = await mountComposer();
    await act(async () => intakes[0]![1](host));
    await vi.waitFor(() => expect(uploads()).toBe(1));
    await act(async () => host.querySelector<HTMLElement>('[aria-label="Cancel upload"]')!.click());
    expect(signals()[0]?.aborted).toBe(true);
    await act(async () => intakes[0]![1](host));
    await vi.waitFor(() => expect(uploads()).toBe(2));
  });

  it("goes along with its line when the PC is out of reach, and the line waits instead of the box", async () => {
    const bot: Bot = { id: "b1", threadId: "t1", name: "Bot", title: "", description: "", notifications: false, color: "blue", unread: false, busy: false, messages: [], modelSelection: { instanceId: "inst", model: "m" } };
    const { host, uploads, engineReady } = await mountComposer({ bot });
    const live = FakeEventSource.last!;
    await act(async () => {
      live.onopen!();
      live.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" });
    });
    await engineReady;
    await act(async () => live.onerror!());
    const box = host.querySelector("textarea")!;
    await act(async () => intakes[1]![1](host));
    await vi.waitFor(() => expect(uploads()).toBe(1));
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "look at this");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true })));
    expect(box.value).toBe("");
    expect(getDraftAttachments(localStorage, "bot:b1:t1")).toEqual([]);
    const [kept] = unconfirmedSends();
    expect(kept!.send).toMatchObject({ text: "look at this", sending: { botId: "b1", waiting: true, attachments: [{ kind: "upload", name: "shot.png" }] } });
    expect(host.textContent).not.toContain("Not sent");
  });

  it("lets go of a picture that finished while the chat was away", async () => {
    const bot = { id: "b1", threadId: "t1", name: "Bot", busy: false, activity: "idle", messages: [], modelSelection: { instanceId: "inst", model: "m" } } as unknown as Bot;
    const first = await mountComposer({ bot });
    await act(async () => intakes[0]![1](first.host));
    await vi.waitFor(() => expect(first.uploads()).toBe(1));
    await unmount?.();
    unmount = null;
    await act(async () => first.answer());
    await vi.waitFor(() => expect([...uploadJobs().values()][0]?.phase).toBe("done"));
    expect(localStorage.getItem("omb-draft-attachments")).toContain('"kind":"image"');
    await mountComposer({ bot });
    await vi.waitFor(() => expect(uploadJobs().size).toBe(0));
  });
});

describe("document still uploading", () => {
  it("shows its chip at once and Send waits for it", async () => {
    const { host, answer, uploads } = await mountComposer();
    await act(async () => {
      const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
      Object.defineProperty(input, "files", { value: [new File([new Uint8Array([1, 2, 3])], "plan.pdf", { type: "application/pdf" })], configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await vi.waitFor(() => expect(uploads()).toBe(1));
    expect(host.querySelector<HTMLButtonElement>('button[title="Send after the upload finishes"]')?.disabled).toBe(true);
    const [, init] = vi.mocked(fetch).mock.calls.find(([url]) => String(url).includes("/api/attachments"))!;
    expect(new Headers(init?.headers).get("x-attachment-name")).toBe("plan.pdf");
    await act(async () => answer());
    await vi.waitFor(() => expect(getDraftAttachments(localStorage, "bot::")).toEqual([expect.objectContaining({ kind: "file", path: "/tmp/shot.png", name: "plan.pdf" })]));
  });
});

describe("big file upload", () => {
  it("blocks Send while the upload runs and allows it once the chip is a file", async () => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    const id = "0f0e0d0c-0b0a-4000-8000-000000000002";
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/uploads") return Response.json({ id, offset: 0, chunkBytes: 8388608 }, { status: 201 });
      if (String(url).startsWith(`/api/uploads/${id}/chunk`)) {
        await finished;
        return Response.json({ offset: 3, done: true, path: "/pc/Wink/clip.mp4", name: "clip.mp4", size: 3, type: "video/mp4" });
      }
      return Response.json({ error: "not in this test" }, { status: 404 });
    }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(StoreProvider, null, createElement(Composer, {}))));
    unmount = async () => {
      await act(async () => root.unmount());
      host.remove();
    };
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    const clip = new File([new Uint8Array([1, 2, 3])], "clip.mp4", { type: "video/mp4" });
    Object.defineProperty(input, "files", { value: [clip], configurable: true });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    const sendButton = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>('button[title="Send after the upload finishes"]');
      expect(button).not.toBeNull();
      return button!;
    });
    expect(sendButton.disabled).toBe(true);
    expect(host.textContent).toContain("clip.mp4");
    await act(async () => finish());
    await vi.waitFor(() => expect(sendButton.disabled).toBe(false));
    expect(host.querySelector('[aria-label="Remove file"]')).not.toBeNull();
    expect(localStorage.getItem("omb-draft-attachments")).toContain("/pc/Wink/clip.mp4");
  });
});

describe("big file recovery", () => {
  const id = "0f0e0d0c-0b0a-4000-8000-000000000003";
  const newId = "0f0e0d0c-0b0a-4000-8000-000000000004";
  const clip = () => new File(["0123456789"], "clip.mp4", { type: "video/mp4", lastModified: 7 });
  const finished = (path = "/pc/Wink/clip.mp4") => Response.json({ offset: 10, done: true, path, name: "clip.mp4", size: 10, type: "video/mp4" });
  const draft = () => getDraftAttachments(localStorage, "bot::");

  async function mount(fetch: (url: string, init?: RequestInit) => Promise<Response>) {
    const routes: string[] = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/bots?messages=200") return Response.json({ bots: [], groups: [], cursor: "stream00:0" });
      if (url.startsWith("/api/uploads")) routes.push(`${init?.method ?? "GET"} ${url}`);
      return fetch(url, init);
    }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(StoreProvider, null, createElement(Composer, {}))));
    unmount = async () => {
      await act(async () => root.unmount());
      host.remove();
    };
    return { host, routes };
  }

  async function pick(input: HTMLInputElement, file: File) {
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  }

  it.each([false, true])("stores the finished file before the reload hold lets go (unmounted: %s)", async (away) => {
    let finish!: () => void;
    const last = new Promise<void>((resolve) => (finish = resolve));
    const { host, routes } = await mount(async (url) => {
      if (url === "/api/uploads") return Response.json({ id, offset: 0, chunkBytes: 8388608 }, { status: 201 });
      await last;
      return finished();
    });
    await pick(host.querySelector<HTMLInputElement>('input[type="file"]')!, clip());
    await vi.waitFor(() => expect(routes).toContain(`POST /api/uploads/${id}/chunk?offset=0`));
    if (away) {
      await unmount?.();
      unmount = null;
    }
    let draftAtRelease: unknown[] = [];
    const stop = onHoldReleased(() => (draftAtRelease = draft()));
    await act(async () => finish());
    await vi.waitFor(() => expect(reloadHeld()).toBe(false));
    stop();
    expect(draftAtRelease).toEqual([expect.objectContaining({ kind: "file", path: "/pc/Wink/clip.mp4", uploadId: id })]);
  });

  it.each([
    ["done", () => finished(), "0123456789", [`GET /api/uploads/${id}`, `GET /api/uploads/${id}?from=0&to=10`], id],
    ["partial", () => Response.json({ offset: 6, size: 10, done: false }), "012345", [`GET /api/uploads/${id}`, `GET /api/uploads/${id}?from=0&to=6`, `POST /api/uploads/${id}/chunk?offset=6`], id],
    [
      "different file's",
      () => Response.json({ offset: 6, size: 10, done: false }),
      "01_345",
      [`GET /api/uploads/${id}`, `GET /api/uploads/${id}?from=0&to=6`, "POST /api/uploads", `POST /api/uploads/${newId}/chunk?offset=0`],
      newId,
    ],
    [
      "gone",
      () => Response.json({ code: "gone" }, { status: 404 }),
      "",
      [`GET /api/uploads/${id}`, "POST /api/uploads", `POST /api/uploads/${newId}/chunk?offset=0`],
      newId,
    ],
  ] as const)("re-picking a %s upload asks its saved session first", async (_name, saved, there, expected, uploadId) => {
    const old = uploadAttachment(clip());
    old.uploadId = id;
    setDraftAttachments(localStorage, "bot::", [old]);
    const { host, routes } = await mount(async (url) => {
      if (url === `/api/uploads/${id}`) return saved();
      if (url === "/api/uploads") return Response.json({ id: newId, offset: 0, chunkBytes: 8388608 }, { status: 201 });
      if (url.includes("?from=")) return Response.json({ sha256: createHash("sha256").update(there).digest("hex") });
      return finished();
    });
    const repick = [...host.querySelectorAll("button")].find((button) => button.textContent === "Pick the file again to resume")!;
    await act(async () => repick.click());
    await pick(host.querySelectorAll<HTMLInputElement>('input[type="file"]')[1]!, clip());
    await vi.waitFor(() => expect(draft()).toEqual([expect.objectContaining({ kind: "file", path: "/pc/Wink/clip.mp4", uploadId })]));
    expect(routes).toEqual(expected);
    expect(document.activeElement).toBe(host.querySelector("textarea"));
  });

  it("says in the box why an upload is stuck and clears it once the upload is removed", async () => {
    const { host } = await mount(async (url, init) => {
      if (url === "/api/uploads") return Response.json({ id, offset: 0, chunkBytes: 8388608 }, { status: 201 });
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      if (url === `/api/uploads/${id}`) return Response.json({ offset: 0, size: 10, done: false });
      throw new TypeError("Failed to fetch");
    });
    await pick(host.querySelector<HTMLInputElement>('input[type="file"]')!, clip());
    await vi.waitFor(() => expect(host.textContent).toContain("Can't reach the PC for clip.mp4"));
    await act(async () => host.querySelector<HTMLElement>('[aria-label="Cancel upload"]')!.click());
    await vi.waitFor(() => expect(host.textContent).not.toContain("Can't reach the PC"));
  });

  it("keeps trying a file the PC can't save, then names the file and the reason, and never says Can't reach the PC", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const html = new File(["<html>hi</html>"], "report.html", { type: "text/html", lastModified: 7 });
    const { host } = await mount(async (url, init) => {
      if (url === "/api/uploads") return Response.json({ id, offset: 0, chunkBytes: 8388608 }, { status: 201 });
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      if (url === `/api/uploads/${id}`) return Response.json({ offset: 0, size: html.size, done: false });
      return Response.json({ code: "save_failed", error: "disk write error" }, { status: 500 });
    });
    const box = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "check this");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await pick(host.querySelector<HTMLInputElement>('input[type="file"]')!, html);
    await vi.waitFor(() => expect(host.textContent).toContain("Resuming"));
    expect(host.textContent).not.toContain("Can't reach the PC");
    await act(async () => { await vi.advanceTimersByTimeAsync(170_000); });
    await vi.waitFor(() => expect(host.textContent).toContain("report.html couldn't be saved on this PC"));
    expect(host.textContent).not.toContain("Can't reach the PC");
    expect(host.textContent).not.toContain("Resuming");
    await act(async () => host.querySelector<HTMLElement>('[aria-label="Cancel upload"]')!.click());
    await vi.waitFor(() => expect(host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')?.disabled).toBe(false));
  });

  it("removing a finished file chip leaves the file on the PC", async () => {
    const sent = fileAttachment("clip.mp4", "/pc/Wink/clip.mp4", 10, "video/mp4");
    sent.uploadId = id;
    setDraftAttachments(localStorage, "bot::", [sent]);
    const { host, routes } = await mount(async () => new Response(null, { status: 204 }));
    await act(async () => host.querySelector<HTMLElement>('[aria-label="Remove file"]')!.click());
    expect(draft()).toEqual([]);
    expect(routes).toEqual([]);
  });
});
