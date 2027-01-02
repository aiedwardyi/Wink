// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { botDraftId } from "@/lib/drafts";
import { en } from "@/lib/i18n-catalog";
import { StoreProvider, useStoreSelect, type Bot } from "@/state/store";

import { Composer } from "./Composer";

const shrink = vi.hoisted(() => ({ done: (_path: string) => {} }));
vi.mock("@/lib/shrink-image", () => ({
  shrunkPicture: () => new Promise<string>((resolve) => (shrink.done = resolve)),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const bot: Bot = {
  id: "bot-1", threadId: "thread-1", name: "Scout", title: "", description: "",
  notifications: false, color: "blue", unread: false, messages: [], busy: false, activity: "idle",
  modelSelection: { instanceId: "inst", model: "m" },
};

let unmount: (() => Promise<void>) | null = null;

// until the engine list is in the store, every bot counts as one that sees pictures
let engines = 0;
const Engines = () => {
  engines = useStoreSelect((state) => state.instances.length);
  return null;
};

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount({ images = true, picture }: { images?: boolean; picture?: Promise<string | void> } = {}) {
  const sent: string[] = [];
  const sentTo: string[] = [];
  const uploads: string[] = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [], computerControl: {} });
    if (path === "/api/attachments") {
      const name = decodeURIComponent(new Headers(init?.headers).get("x-attachment-name") ?? "") || (await new Response(init?.body).text());
      uploads.push(name);
      return Response.json({ path: (await picture) ?? `C:\\att\\${name}`, name, mime: "text/plain", bytes: 1 });
    }
    if (path === "/api/instances") return Response.json({ instances: [{ instanceId: "inst", capabilities: { images } }] });
    if (init?.method === "POST" && path.endsWith("/messages")) {
      sent.push(JSON.parse(String(init.body)).text);
      sentTo.push(path);
      return Response.json({ ok: true, threadId: bot.threadId }, { status: 202 });
    }
    return Response.json({ error: "not in this test" }, { status: 404 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const show = (open: Bot) => act(async () => root.render(createElement(StoreProvider, null, createElement(Engines), createElement(Composer, { key: open.threadId, bot: open }))));
  await show(bot);
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" });
  });
  await vi.waitFor(() => expect(engines).toBe(1));
  let box = host.querySelector("textarea")!;
  const removes = () => [...host.querySelectorAll<HTMLElement>('[data-attachment-tray] button[aria-label^="Remove"]')];
  return {
    pick: (...picked: File[]) =>
      act(async () => {
        const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
        Object.defineProperty(input, "files", { value: picked, configurable: true });
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }),
    drop: (...picked: File[]) =>
      act(async () => {
        const event = new Event("drop", { cancelable: true });
        Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files: picked } });
        window.dispatchEvent(event);
      }),
    sent,
    sentTo,
    uploads,
    pasteFiles: (...files: File[]) =>
      act(async () => {
        const event = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "clipboardData", { value: { files, getData: () => "" } });
        box.dispatchEvent(event);
      }),
    host,
    get box() { return box; },
    go: async (open: Bot) => {
      await show(open);
      box = host.querySelector("textarea")!;
    },
    type: (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
        box.dispatchEvent(new Event("input", { bubbles: true }));
      }),
    paste: (text: string, selection: [number, number]) =>
      act(async () => {
        box.setSelectionRange(selection[0], selection[1]);
        const event = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "clipboardData", { value: { files: [], getData: () => text } });
        box.dispatchEvent(event);
      }),
    display: () =>
      act(async () => host.querySelector('[aria-label="Display pasted text in chat box"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true }))),
    chips: () => removes().map((remove) => remove.parentElement!.title.split("\\").at(-1)),
    remove: () => act(async () => removes()[0]!.click()),
    send: () =>
      act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }))),
  };
}

const onDisk = ({ name }: File) => `C:\\pics\\${name}`;

it("checks just the new file and sends without waiting for the disk", async () => {
  let wake!: (gone: boolean) => void;
  const disk = new Promise<boolean>((resolve) => (wake = resolve));
  const fileGone = vi.fn(() => disk);
  vi.stubGlobal("ogb", { getPathForFile: onDisk, fileGone });
  const ui = await mount();
  for (const name of ["plan.txt", "notes.txt"]) await ui.pick(new File(["x"], name, { type: "text/plain" }));
  await ui.type("review");
  await ui.send();
  const before = [...ui.sent];
  await act(async () => wake(false));
  expect(before).toEqual([expect.stringMatching(/review[\s\S]*plan\.txt[\s\S]*notes\.txt/)]);
  expect(fileGone.mock.calls).toHaveLength(2);
});

it("keeps a missing file warning in its chat until the file returns", async () => {
  let first!: (missing: boolean) => void;
  const fileGone = vi.fn(async () => true).mockImplementationOnce(() => new Promise<boolean>((resolve) => (first = resolve)));
  vi.stubGlobal("ogb", { getPathForFile: onDisk, fileGone });
  const ui = await mount();
  await ui.pick(new File(["x"], "moved.txt", { type: "text/plain" }));
  await ui.type("review");
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await act(async () => first(false));
  await ui.send();
  expect(ui.sent).toEqual([]);
  expect(ui.box.value).toBe("review");
  expect(ui.chips()).toEqual(["moved.txt"]);
  expect(ui.host.textContent).toContain("That file no longer exists");
  await ui.go({ ...bot, id: "bot-2", threadId: "thread-2" });
  expect(ui.host.textContent).not.toContain("That file no longer exists");
  await ui.go(bot);
  expect(ui.host.textContent).toContain("That file no longer exists");
  expect(fileGone).toHaveBeenCalledTimes(3);
  fileGone.mockResolvedValue(false);
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await ui.send();
  expect(ui.sent).toEqual([expect.stringContaining("moved.txt")]);
  expect(fileGone).toHaveBeenCalledTimes(4);
});

it("checks only missing files on a refused Enter and notices their return without leaving the window", async () => {
  const missing = new Set(["C:\\pics\\one.txt", "C:\\pics\\two.txt"]);
  const fileGone = vi.fn(async (path: string) => missing.has(path));
  vi.stubGlobal("ogb", { getPathForFile: onDisk, fileGone });
  const ui = await mount();
  await ui.pick(...["one.txt", "two.txt", "here.txt"].map((name) => new File(["x"], name, { type: "text/plain" })));
  await ui.type("review");
  fileGone.mockClear();
  missing.delete("C:\\pics\\one.txt");
  await ui.send();
  expect(fileGone.mock.calls).toEqual([["C:\\pics\\one.txt"], ["C:\\pics\\two.txt"]]);
  expect(ui.host.textContent).toContain("That file no longer exists");
  missing.clear();
  await ui.send();
  expect(ui.sent).toEqual([]);
  expect(ui.box.value).toBe("review");
  expect(ui.host.textContent).not.toContain("That file no longer exists");
  await ui.send();
  expect(ui.sent).toEqual([expect.stringMatching(/review[\s\S]*one\.txt[\s\S]*two\.txt[\s\S]*here\.txt/)]);
  expect(fileGone.mock.calls).toEqual([["C:\\pics\\one.txt"], ["C:\\pics\\two.txt"], ["C:\\pics\\two.txt"]]);
});

it("keeps a missing file and its words until the path is back", async () => {
  const path = "C:\\pics\\rain.txt";
  let gone = true;
  const fileGone = vi.fn(async () => gone);
  vi.stubGlobal("ogb", { getPathForFile: onDisk, fileGone });
  const ui = await mount();
  await ui.pick(new File(["notes"], "rain.txt", { type: "text/plain" }));
  await ui.type("what day?");
  await ui.send();
  expect(ui.sent).toEqual([]);
  expect(ui.box.value).toBe("what day?");
  expect(ui.chips()).toEqual(["rain.txt"]);
  expect(ui.host.textContent).toContain("That file no longer exists");
  expect(fileGone).toHaveBeenCalledWith(path);
  gone = false;
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await ui.send();
  await vi.waitFor(() => expect(ui.sent).toEqual([expect.stringMatching(/what day\?[\s\S]+rain\.txt/)]));
});

describe("an empty file", () => {
  const empty = new File([], "empty.txt", { type: "text/plain" });

  it.each([["pick", false], ["drop", false], ["pasteFiles", false], ["pick", true], ["drop", true], ["pasteFiles", true]] as const)("%s: is named, gets no chip and holds up nothing (from this PC's disk %s)", async (way, disk) => {
    if (disk) vi.stubGlobal("ogb", { getPathForFile: onDisk });
    const ui = await mount();
    await ui[way](empty, new File(["notes"], "plan.pdf", { type: "application/pdf" }));
    await vi.waitFor(() => expect(ui.chips()).toEqual(["plan.pdf"]));
    expect(ui.host.textContent).toContain("empty.txt is empty.");
    await ui.type("review");
    await vi.waitFor(async () => {
      await ui.send();
      expect(ui.sent).toEqual([expect.stringMatching(/review[\s\S]*plan\.pdf/)]);
    });
    expect(ui.sent[0]).not.toContain("empty.txt");
  });

  it("alone leaves the words to send", async () => {
    const ui = await mount();
    await ui.type("review");
    await ui.pick(empty);
    await ui.send();
    await vi.waitFor(() => expect(ui.sent).toEqual(["review"]));
  });

  it("is not what a folder from this PC's disk is", async () => {
    vi.stubGlobal("ogb", { getPathForFile: onDisk });
    const ui = await mount();
    await ui.drop(new File([], "reports"));
    await vi.waitFor(() => expect(ui.chips()).toEqual(["reports"]));
  });
});

describe("a picked file still being looked at after Enter", () => {
  const start = async () => {
    let answer!: (gone: boolean) => void;
    const looked = new Promise<boolean>((resolve) => (answer = resolve));
    vi.stubGlobal("ogb", {
      getPathForFile: onDisk,
      fileGone: vi.fn(() => looked),
      localMediaFile: ({ path }: { path: string }) => looked.then((gone) => (gone ? null : path)),
    });
    const ui = await mount();
    await ui.pick(new File(["notes"], "plan.txt", { type: "text/plain" }));
    await ui.type("first");
    await ui.send();
    return { ui, answer: (gone: boolean) => act(async () => answer(gone)) };
  };
  const FIRST = expect.stringMatching(/^first\s[\s\S]*plan\.txt/);

  it("goes once with the words of that Enter, and what was typed and dropped since stays", async () => {
    const { ui, answer } = await start();
    await ui.send();
    await ui.type("second");
    await ui.drop(new File(["x"], "later.txt", { type: "text/plain" }));
    await answer(false);
    await vi.waitFor(() => expect(ui.sent).toEqual([FIRST]));
    expect(ui.sent[0]).not.toContain("later.txt");
    expect(ui.box.value).toBe("second");
    expect(ui.chips()).toEqual(["later.txt"]);
  });

  it("goes to its own chat when the person is in another one by then", async () => {
    const { ui, answer } = await start();
    await ui.go({ ...bot, id: "bot-2", threadId: "thread-2" });
    await ui.type("for the other chat");
    await answer(false);
    await vi.waitFor(() => expect(ui.sent).toEqual([FIRST]));
    expect(ui.sentTo).toEqual(["/api/bots/bot-1/messages"]);
    expect(ui.box.value).toBe("for the other chat");
    await ui.go(bot);
    expect([ui.box.value, ui.chips()]).toEqual(["", []]);
  });

  it("goes before the line sent right after it", async () => {
    const { ui, answer } = await start();
    await ui.type("second");
    await ui.send();
    await answer(false);
    await vi.waitFor(() => expect(ui.sent).toEqual([FIRST, "second"]));
  });
});

it("keeps the note and picture from one paste in order", async () => {
  const ui = await mount();
  await ui.pasteFiles(new File(["notes"], "plan.txt", { type: "text/plain" }), new File(["map.png"], "map.png", { type: "image/png" }));
  await vi.waitFor(() => expect(ui.chips()).toContain("map.png"));
  expect(ui.chips()).toEqual(["plan.txt", "map.png"]);
  await ui.send();
  await vi.waitFor(() => expect(ui.sent).toEqual([expect.stringMatching(/plan\.txt[\s\S]+map\.png/)]));
});

it.each(["pasteFiles", "pick"] as const)("%s: demotes an image to a file without the image-support notice", async (way) => {
  const notice = () => [en["composer.imageUnsupported"], en["composer.imageLoading"]].filter((text) => document.body.textContent!.includes(text));
  const ui = await mount({ images: false });
  await ui[way](new File(["map.png"], "map.png", { type: "image/png" }));
  await vi.waitFor(() => expect(ui.chips()).toEqual(["map.png"]));
  expect(notice()).toEqual([]);
  await ui.send();
  await vi.waitFor(() => expect(ui.sent).toEqual([expect.stringMatching(/<attached-file [^>]*name="map\.png"/)]));
  expect(ui.sent[0]).not.toContain("<attached-image");
  expect(notice()).toEqual([]);
});

describe("a picture still being prepared", () => {
  it("takes the cursor after a drop in a browser without checkVisibility", async () => {
    const ui = await mount();
    Object.assign(ui.box, { checkVisibility: undefined });
    await ui.drop(new File(["x"], "notes.txt", { type: "text/plain" }));
    await vi.waitFor(() => expect(document.activeElement).toBe(ui.box));
  });

  it("takes the cursor from the paperclip once a file is picked", async () => {
    const ui = await mount();
    ui.host.querySelector<HTMLElement>('[aria-label="Attach a file"]')!.focus();
    await ui.pick(new File(["x"], "notes.txt", { type: "text/plain" }));
    await vi.waitFor(() => expect(document.activeElement).toBe(ui.box));
  });

  it.each(["the paperclip", "a terminal somebody types in"])("beside an open terminal, a picked file leaves the cursor right with %s", async (from) => {
    const ui = await mount();
    const pane = document.createElement("div");
    pane.className = "show-pane";
    pane.innerHTML = "<div data-pane-terminal><textarea></textarea></div>";
    document.body.append(pane);
    const keys = pane.querySelector("textarea")!;
    const clip = ui.host.querySelector<HTMLElement>('[aria-label="Attach a file"]')!;
    (from === "the paperclip" ? clip : keys).focus();
    await ui.drop(new File(["x"], "dropped.txt", { type: "text/plain" }));
    expect(document.activeElement).not.toBe(ui.box);
    await ui.pick(new File(["x"], "notes.txt", { type: "text/plain" }));
    await vi.waitFor(() => expect(ui.chips()).toEqual(["dropped.txt", "notes.txt"]));
    expect(document.activeElement).toBe(from === "the paperclip" ? ui.box : keys);
    pane.remove();
  });

  it.each(["pick", "drop"] as const)("holds Send until its chip is in the box: %s", async (intake) => {
    vi.stubGlobal("ogb", { getPathForFile: () => "C:\\pics\\big.png" });
    const ui = await mount();
    await ui.type("describe this");
    await ui[intake](new File([new Uint8Array(6 * 1024 * 1024)], "big.png", { type: "image/png" }));
    await ui.send();
    expect(ui.sent).toEqual([]);
    expect(ui.box.value).toBe("describe this");
    await act(async () => shrink.done("C:\\att\\small.png"));
    await ui.send();
    await vi.waitFor(() => expect(ui.sent).toEqual([expect.stringContaining('describe this\n\n<attached-image path="C:\\att\\small.png" />')]));
    expect(ui.sent[0]).toContain('name="big.png"');
  });

  it("keeps a picture ahead of the file dropped while its preview is made", async () => {
    vi.stubGlobal("ogb", { getPathForFile: onDisk });
    const ui = await mount();
    await ui.drop(new File([new Uint8Array(6 * 1024 * 1024)], "big.png", { type: "image/png" }));
    await ui.drop(new File(["notes"], "plan.txt", { type: "text/plain" }));
    expect(ui.chips()).toEqual(["plan.txt"]);
    await act(async () => shrink.done("C:\\att\\small.png"));
    expect(ui.chips()).toEqual(["big.png", "plan.txt"]);
    await ui.send();
    await vi.waitFor(() => expect(ui.sent).toEqual([expect.stringMatching(/big\.png[\s\S]+plan\.txt/)]));
  });

  it("comes into the box open now when the chat was left meanwhile", async () => {
    vi.stubGlobal("ogb", { getPathForFile: onDisk });
    const ui = await mount();
    await ui.pick(new File([new Uint8Array(6 * 1024 * 1024)], "big.png", { type: "image/png" }));
    await unmount!();
    const back = await mount();
    await back.pick(new File(["notes"], "plan.pdf", { type: "application/pdf" }));
    await act(async () => shrink.done("C:\\att\\small.png"));
    expect(back.chips()).toEqual(["plan.pdf", "big.png"]);
    await unmount!();
    expect((await mount()).chips()).toEqual(["plan.pdf", "big.png"]);
  });
});

describe("a picture picked for an AI that opens it as a file", () => {
  const COPY = "C:\\data\\attachments\\whole.png";
  const SENT = `describe this\n\n<attached-file path="C:\\pics\\cat.png" name="cat.png" size="7" type="image/png" preview="${COPY}" />`;
  const pickCat = async () => {
    let saved!: (path: string) => void;
    vi.stubGlobal("ogb", { getPathForFile: onDisk });
    const ui = await mount({ images: false, picture: new Promise((resolve) => (saved = resolve)) });
    await ui.type("describe this");
    await ui.pick(new File(["picture"], "cat.png", { type: "image/png" }));
    return { ...ui, saved: () => act(async () => saved(COPY)) };
  };
  const reopen = async () => {
    await unmount!();
    const back = await mount({ images: false });
    return back;
  };

  it("shows in the box at once, and Send takes along the copy for the person's other PCs", async () => {
    const ui = await pickCat();
    expect(ui.host.querySelector('[data-attachment-tray] img[alt="cat.png"]')).not.toBeNull();
    await ui.send();
    expect(ui.sent).toEqual([]);
    await ui.saved();
    await ui.send();
    await vi.waitFor(() => expect(ui.sent).toEqual([SENT]));
  });

  it("gets its own copy when two are picked, one after the other", async () => {
    let saved!: () => void;
    vi.stubGlobal("ogb", { getPathForFile: onDisk });
    const ui = await mount({ images: false, picture: new Promise((resolve) => (saved = resolve)) });
    await ui.pick(...["cat.png", "dog.png"].map((name) => new File([name], name, { type: "image/png" })));
    expect(ui.uploads).toEqual(["cat.png"]);
    await act(async () => saved());
    await vi.waitFor(() => expect(ui.uploads).toEqual(["cat.png", "dog.png"]));
    await vi.waitFor(async () => {
      await ui.send();
      expect(ui.sent).toHaveLength(1);
    });
    expect([...ui.sent[0]!.matchAll(/ name="(.*?)".* preview="(.*?)"/g)].map(([, name, copy]) => [name, copy])).toEqual([["cat.png", "C:\\att\\cat.png"], ["dog.png", "C:\\att\\dog.png"]]);
  });

  it.each(["still away", "back"])("gets its copy also when the chat was left, with the person %s", async (where) => {
    const ui = await pickCat();
    if (where === "still away") {
      await unmount!();
      await ui.saved();
    }
    const back = await reopen();
    if (where === "back") {
      await back.send();
      expect(back.sent).toEqual([]);
      await ui.saved();
    }
    await back.send();
    await vi.waitFor(() => expect(back.sent).toEqual([SENT]));
  });

  it("leaves the words of this window when another one typed over the stored ones", async () => {
    const ui = await pickCat();
    const back = await reopen();
    await back.type("typed here");
    localStorage.setItem("omb-drafts", JSON.stringify({ [botDraftId(bot.id, bot.threadId)]: "typed in the other window" }));
    await ui.saved();
    expect(back.box.value).toBe("typed here");
    await back.send();
    await vi.waitFor(() => expect(back.sent).toEqual([SENT.replace("describe this", "typed here")]));
  });

  it.each(["taken out", "replaced"])("stays gone once it was %s, also when its copy comes later", async (how) => {
    const ui = await pickCat();
    const back = await reopen();
    await back.remove();
    await back.type("something else");
    if (how === "replaced") await back.pick(new File(["plan"], "plan.pdf", { type: "application/pdf" }));
    const left = how === "replaced" ? ["plan.pdf"] : [];
    await ui.saved();
    expect(back.chips()).toEqual(left);
    const later = await reopen();
    expect(later.chips()).toEqual(left);
    await later.send();
    await vi.waitFor(() => expect(later.sent).toHaveLength(1));
    expect(later.sent[0]).not.toContain("cat.png");
  });
});
