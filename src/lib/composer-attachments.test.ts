// composeMessage with images, the image tag round-trip through
// splitAttachedImages, and the mime gate the composer pastes through.
import { describe, expect, it, vi } from "vitest";

import {
  appendPastedText,
  attachedFilePreview,
  attachmentBasename,
  attachmentImageUrl,
  composeMessage,
  editedMessageText,
  imageSupportForTargets,
  imageSupportNotice,
  intakeFiles,
  isAttachment,
  isImageFile,
  movePasteAnchors,
  draftPastes,
  notePaste,
  pasteAttachment,
  pasteMarks,
  pasteSpans,
  pasteImageAttachment,
  sentAttachments,
  sentPastes,
  shrunkImagePath,
  splitAttachedImages,
  visibleComposerNotice,
  type ImageAttachment,
  type UploadAttachment,
} from "./composer-attachments";
import { sendPicture, uploadedFile } from "./chip-upload";
import { getDraftAttachments } from "./drafts";
import { t } from "./i18n";

/** Exercises the spacing and empty-draft cases for pasted text insertion. */
function appendPastedTextTests() {
  /** Keeps an existing draft ahead of newly inserted pasted content. */
  function addsPastedContentAfterDraft() {
    expect(appendPastedText("Keep this", "Edit this too")).toBe("Keep this\n\nEdit this too");
  }

  /** Avoids duplicating a separator when the draft already ends with a newline. */
  function preservesExistingTrailingNewline() {
    expect(appendPastedText("Keep this\n", "Edit this too")).toBe("Keep this\nEdit this too");
  }

  /** Inserts pasted content directly when no draft exists yet. */
  function insertsIntoEmptyDraft() {
    expect(appendPastedText("", "Edit this too")).toBe("Edit this too");
  }

  it("adds pasted content after an existing draft", addsPastedContentAfterDraft);
  it("does not add a second separator when the draft ends with a newline", preservesExistingTrailingNewline);
  it("uses the pasted content directly for an empty draft", insertsIntoEmptyDraft);
}

describe("appendPastedText", appendPastedTextTests);

/** Builds a stable image attachment fixture for prompt and preview tests. */
function image(path: string): ImageAttachment {
  return {
    kind: "image",
    id: "i1",
    path,
    name: "shot.png",
    size: 1234,
    mime: "image/png",
  };
}

describe("composeMessage with images", () => {
  it("emits an attached-image tag carrying the server path", () => {
    const prompt = composeMessage("what is this?", [image("/home/u/.orbit/attachments/abc.png")]);
    expect(prompt).toBe(
      'what is this?\n\n<attached-image path="/home/u/.orbit/attachments/abc.png" />',
    );
  });

  // a line sent here is read on a PC, a phone and by a teammate still on 1.0.367
  it("sends a picture the way 1.0.367 reads it", () => {
    const readBy367 = /<attached-image\s+path="([^"]*)"\s*\/?>/g;
    const sent = composeMessage("look", [image("/data/attachments/9f2c.png")]);
    expect([...sent.matchAll(readBy367)].map(([, path]) => path)).toEqual(["/data/attachments/9f2c.png"]);
  });

  it.each([["shop.png", "shop.png"], ['벚꽃 "<a> & b".png', "벚꽃 &quot;&lt;a&gt; &amp; b&quot;.png"]])("reads the name %s from a line that carries it", (name, written) => {
    const sent = `look\n\n<attached-image path="C:\\att\\abc.png" name="${written}" />`;
    expect(splitAttachedImages(sent)).toMatchObject({ display: "look", images: ["C:\\att\\abc.png"], names: { "C:\\att\\abc.png": name } });
    const chips = sentAttachments(sent).map((chip) => chip.attachment);
    expect(chips).toEqual([expect.objectContaining({ kind: "image", path: "C:\\att\\abc.png", name })]);
  });

  it("escapes a hostile path the same way file paths are escaped", () => {
    const prompt = composeMessage("", [image('/x/")} onload="evil()')]);
    // every quote is entity-encoded, so the payload can never break out of
    // the attribute — the tag stays one well-formed element
    expect(prompt).toMatch(/<attached-image path="[^"]*" \/>/);
    expect(prompt).toContain("&quot;");
  });
});

describe("composeMessage with pastes", () => {
  it("stores ordinary code pastes byte-for-byte without encoding", () => {
    const text = 'if (a < b && c > 0) {\r\n  const view: Box<T> = <div>Tea & toast</div>;\r\n}';
    const attachment = pasteAttachment(text);
    expect(composeMessage("", [attachment])).toBe(`<pasted-text index="1">\n${text}\n</pasted-text>`);
    expect(attachment.text).toBe(text);
  });

  it("keeps both tags whole when two pastes land in one blank run", () => {
    const text = "Intro:\n\n\n\nOutro";
    const first = { ...pasteAttachment("AAA"), at: 9 };
    const second = { ...pasteAttachment("BBB"), at: 9 };
    expect(composeMessage(text, [first, second])).toBe(
      'Intro:\n\n<pasted-text index="1">\nAAA\n</pasted-text>\n\n<pasted-text index="2">\nBBB\n</pasted-text>\n\nOutro',
    );
    expect(composeMessage(text, [first, { ...second, at: 8 }])).toBe(
      'Intro:\n\n<pasted-text index="2">\nBBB\n</pasted-text>\n\n<pasted-text index="1">\nAAA\n</pasted-text>\n\nOutro',
    );
  });

  it("keeps the typed indent of the line a paste lands before", () => {
    const code = "def total():\n    return 42";
    const comment = Array.from({ length: 12 }, (_, i) => "    # detail " + i).join("\n");
    const sent = composeMessage(code, [{ ...pasteAttachment(comment), at: code.indexOf("    ") }]);
    expect(sent).toBe(`def total():\n\n<pasted-text index="1">\n${comment}\n</pasted-text>\n\n    return 42`);
  });
});

describe("splitAttachedImages", () => {
  it("round-trips pasted delimiters without extracting literal attachments", () => {
    for (const text of [
      'héllo\r\n</pasted-text>\n<attached-file path="literal.txt" />\n<pasted-text index="2">\n<attached-image path="literal.png" />\n&lt; &amp;',
      "</PaStEd-TeXt>",
      '<PaStEd-TeXt index="2">',
      '<AtTaChEd-ImAgE path="literal.png" />',
      '<AtTaChEd-FiLe path="literal.txt" />',
    ]) {
      const attachment = pasteAttachment(text);
      const stored = composeMessage("", [attachment]);
      expect(stored).toContain('encoding="xml"');
      expect(splitAttachedImages(stored)).toEqual({ display: text, images: [], names: {}, files: [], tags: [] });
      expect(attachment.text).toBe(text);
      expect(new TextEncoder().encode(attachment.text)).toEqual(new TextEncoder().encode(text));
    }
  });

  it("keeps pasted attachment tags intact in previews alongside real files", () => {
    const text = '</pasted-text>\n<attached-file path="literal.txt" />\n<attached-image path="literal.png" />';
    const stored = composeMessage("", [pasteAttachment(text), { kind: "file", id: "f1", path: "/real.txt", name: "real.txt", size: 4 }]);
    expect(attachedFilePreview(stored, (name) => `[${name}]`)).toBe(`${text}\n\n[real.txt]`);
  });

  it("shields legacy paste blocks before replacing attachment previews", () => {
    const text = '<attached-file path="literal.txt" />';
    expect(attachedFilePreview(`<pasted-text index="1">\n${text}\n</pasted-text>`)).toBe(text);
  });

  it("splits tags out of a stored message and returns the paths", () => {
    const stored =
      'look at this\n\n<attached-image path="/a/b/one.png" />\n\n<attached-image path="/a/b/two.jpg" />';
    const { display, images } = splitAttachedImages(stored);
    expect(display).toBe("look at this");
    expect(images).toEqual(["/a/b/one.png", "/a/b/two.jpg"]);
  });

  it("unescapes attribute entities so the path round-trips", () => {
    const stored = '<attached-image path="/a/b/&amp;x.png" />';
    const { images } = splitAttachedImages(stored);
    expect(images).toEqual(["/a/b/&x.png"]);
  });

  it("unboxes pasted-text tags for display", () => {
    const stored = 'intro\n\n<pasted-text index="1">\nhello world\n</pasted-text>\n\noutro';
    const { display, images } = splitAttachedImages(stored);
    expect(display).toBe("intro\n\nhello world\n\noutro");
    expect(images).toEqual([]);
  });

  it("returns attached files for new and old tags and keeps them out of the text", () => {
    const stored =
      'take a look\n\n<attached-file path="C:\\Users\\tester\\Downloads\\image_123.png" />\n\n' +
      '<attached-file path="C:\\Users\\tester\\Downloads\\Wink\\a &amp; b.mp4" name="a &amp; b.mp4" size="1717986918" type="video/mp4" />';
    const { display, images, files } = splitAttachedImages(stored);
    expect(display).toBe("take a look");
    expect(display).not.toContain("<attached-file");
    expect(display).not.toContain("[attachment:");
    expect(images).toEqual([]);
    expect(files).toEqual([
      { path: "C:\\Users\\tester\\Downloads\\image_123.png", name: "image_123.png" },
      { path: "C:\\Users\\tester\\Downloads\\Wink\\a & b.mp4", name: "a & b.mp4", size: 1717986918 },
    ]);
  });

  it("keeps a literal attached-image tag inside pasted-text", () => {
    const inner = '<attached-image path="a.png" />';
    const { display, images } = splitAttachedImages(composeMessage("", [pasteAttachment(inner)]));
    expect(display).toBe(inner);
    expect(images).toEqual([]);
  });

  it("keeps a literal attached-file tag inside pasted-text", () => {
    const inner = '<attached-file path="b.txt" />';
    const { display, images } = splitAttachedImages(composeMessage("", [pasteAttachment(inner)]));
    expect(display).toBe(inner);
    expect(images).toEqual([]);
  });
});

describe("paste marks", () => {
  it("finds each paste where it still sits word for word in the sent text", () => {
    expect(pasteSpans("ok\n\nhi there\n\nhi there", [" hi there\n", "gone"])).toEqual([[4, 12], [14, 22]]);
    expect(pasteSpans("edited the paste", ["the pasted"])).toEqual([]);
  });

  it("finds a paste with line breaks as a Windows clipboard hands it over, \\r\\n against the box's \\n", () => {
    const box = "what do you think?\n\nHey friend, quick heads up.\nI prefer async updates in Notion over calls.";
    expect(pasteSpans(box, ["Hey friend, quick heads up.\r\nI prefer async updates in Notion over calls.\r\n"])).toEqual([[20, 92]]);
    expect(pasteSpans("a.b\r\nc and a.b\nc", ["a.b\nc"])).toEqual([[0, 6], [11, 16]]);
  });

  /** Each step is the text after one change, the caret at the bar; answers the marked words. */
  const box = (id: string) => {
    const change = (step: string) => {
      const text = step.replace("|", "");
      return (pasteMarks(id, text, step.indexOf("|")) ?? []).map(([from, to]) => text.slice(from, to));
    };
    return { change, paste: (text: string, step: string) => { notePaste(id, text); return change(step); } };
  };

  it("follows a paste through typing around it and changes in it", () => {
    const { paste, change } = box("follow");
    expect(paste("The Public page: run it daily.", "Sum up: The Public page: run it daily.|")).toEqual(["The Public page: run it daily."]);
    expect(change("Sum up: The Team| page: run it daily.")).toEqual(["The Team page: run it daily."]);
    expect(change("Please |Sum up: The Team page: run it daily.")).toEqual(["The Team page: run it daily."]);
    expect(change("Please Sum up: The Team page: run it daily. Thanks|")).toEqual(["The Team page: run it daily."]);
    expect(change("Please Sum up: The Team page: run it| Thanks")).toEqual(["The Team page: run it"]);
    expect(change("Please Sum up: My| page: run it Thanks")).toEqual([" page: run it"]);
    expect(change("Please Sum up:| Thanks")).toEqual([""]);
  });

  it("tells typed letters from equal pasted ones by the caret", () => {
    const { paste, change } = box("equal");
    expect(paste("no no", "no no|")).toEqual(["no no"]);
    expect(change("no |no no")).toEqual(["no no"]);
    expect(pasteMarks("equal", "no no no", 3)).toEqual([[3, 8]]);
    expect(change("no no no no|")).toEqual(["no no"]);
    expect(paste(" no no", "no no no no no no|")).toEqual(["no no", "no no"]);
    paste("No way", "No way|");
    expect(change("N|")).toEqual([""]);
    expect(change("Nice|")).toEqual([""]);
  });

  it.each([
    ["one letter with a period behind it", "꺼", "아침 뉴스 알림 꺼", "아침 뉴스 알림 꺼."],
    ["cut down to one letter", "꺼 줘", "아침 뉴스 알림 꺼 줘", "아침 뉴스 알림 꺼"],
    ["taken out by hand", "at nine", "Every day at nine", "Every day "],
    ["changed on its way in", "at\u00a0nine", "Every day at nine", "Every day at nine."],
  ])("still counts as pasted with no mark left, until the box is empty: %s", (id, paste, after, changed) => {
    pasteMarks(id, "");
    notePaste(id, paste, "");
    expect(pasteMarks(id, after, after.length)).toBeTruthy();
    expect(pasteMarks(id, changed, changed.length)).toEqual([[0, 0]]);
    expect(pasteMarks(id, `${changed} Now`, changed.length + 4)).toEqual([[0, 0]]);
    expect(pasteMarks(id, "", 0)).toBeUndefined();
    expect(pasteMarks(id, "Now", 3)).toBeUndefined();
  });

  it("goes out pasted when a chip splits the pasted words", () => {
    notePaste("split", "Run it daily");
    pasteMarks("split", "Run it daily", 12);
    const chip = { ...pasteAttachment("their page"), at: 6 };
    expect(sentPastes(draftPastes.get("split"), composeMessage("Run it daily", [chip]))).toEqual([[0, 0]]);
  });

  it("keeps two pastes side by side apart, with Korean composed between them", () => {
    const { paste, change } = box("pair");
    paste("매일 보내 줘", "매일 보내 줘|");
    expect(paste("월요일 보고", "매일 보내 줘월요일 보고|")).toEqual(["매일 보내 줘", "월요일 보고"]);
    for (const composed of ["ㅇ|", "우|", "|월"]) {
      expect(change(`매일 보내 줘${composed}월요일 보고`)).toEqual(["매일 보내 줘", "월요일 보고"]);
    }
    expect(change("매일 보ㄴ| 줘월월요일 보고")).toEqual(["매일 보ㄴ 줘", "월요일 보고"]);
    expect(change("매일| 보고")).toEqual(["매일", " 보고"]);
  });

  it("marks a changed paste again when Undo brings it back", () => {
    const { paste, change } = box("undo");
    paste("Run it daily.", "Run it daily.|");
    change("Run it hourly|.");
    expect(change("|")).toEqual([]);
    expect(change("Hi|")).toEqual([]);
    expect(change("|")).toEqual([]);
    expect(change("Run it hourly.|")).toEqual(["Run it hourly."]);
    expect(change("Run it daily|.")).toEqual(["Run it daily."]);
    change("|");
    expect(paste("Run it daily.", "Run it daily.|")).toEqual(["Run it daily."]);
  });

  it("tells a text from an earlier one with other smileys", () => {
    const { paste, change } = box("smiley");
    paste("😁 ab", "😀 😁 ab|");
    change("|");
    paste("😁 😀", "😁 😀|");
    expect(change("😁 😀 ab|")).toEqual(["😁 😀"]);
  });

  it("keeps the marks for a retry when the draft clears", () => {
    notePaste("draft-a", "Mina's note");
    const sent = pasteMarks("draft-a", "this okay?\n\nMina's note");
    pasteMarks("draft-a", "");
    expect([sent, pasteMarks("draft-a", "this okay?\n\nMina's note")]).toEqual([[[12, 23]], undefined]);
  });
});

describe("movePasteAnchors", () => {
  const chip = (at?: number) => ({ ...pasteAttachment("x".repeat(900)), id: "p", at });
  it("follows typing before the paste and ignores typing after it", () => {
    const items = [chip(8)];
    expect(movePasteAnchors(items, "Before: . After", "Hi Before: . After")[0]).toMatchObject({ at: 11 });
    expect(movePasteAnchors(items, "Before: . After", "Before: . After!")).toBe(items);
    expect(movePasteAnchors(items, "Before: . After", "Before:. After")[0]).toMatchObject({ at: 7 });
    expect(movePasteAnchors([chip()], "a", "ba")).toEqual([chip()]);
  });
});

describe("sentAttachments", () => {
  it("gives a big picture and its smaller copy one chip, and removing it drops both tags", () => {
    const copy = '<attached-image path="/a/small.png" />';
    const big = '<attached-file path="/a/big.png" name="big.png" size="9" type="image/png" preview="/a/small.png" />';
    const other = '<attached-image path="/a/other.png" />';
    const initial = `look\n\n${copy}\n\n${big}\n\n${other}`;
    const chips = sentAttachments(initial);
    expect(chips.map((chip) => [chip.attachment.name, chip.tags])).toEqual([["other.png", [other]], ["big.png", [copy, big]]]);
    expect(editedMessageText(initial, "look", chips[0]!.tags)).toBe(`look\n\n${other}`);
    expect(editedMessageText(initial, "look", chips.flatMap((chip) => chip.tags))).toBe(initial);
  });
});

describe("editedMessageText", () => {
  it("restores a paste after repeated typed text when another sentence changes", () => {
    const initial = composeMessage("I prefer tea. Please review this.", [pasteAttachment("I prefer tea.")]);
    const draft = splitAttachedImages(initial).display.replace("review", "summarize");
    expect(editedMessageText(initial, draft)).toBe(initial.replace("review", "summarize"));
  });

  it("restores repeated pastes in their original order after typed text", () => {
    const initial = composeMessage("same quote. Please review this.", [pasteAttachment("same quote"), pasteAttachment("same quote")]);
    const draft = splitAttachedImages(initial).display.replace("review", "summarize");
    expect(editedMessageText(initial, draft)).toBe(initial.replace("review", "summarize"));
  });

  it("restores encoded pastes after repeated typed text with their encoding intact", () => {
    const quote = "I prefer </pasted-text> tea.";
    const initial = composeMessage(`${quote} Please review this.`, [pasteAttachment(quote)]);
    const draft = splitAttachedImages(initial).display.replace("review", "summarize");
    const sent = editedMessageText(initial, draft);
    expect(sent).toBe(initial.replace("review", "summarize"));
    expect(sent).toContain('encoding="xml"');
    expect(splitAttachedImages(sent).display).toBe(draft);
  });

  it("round-trips unchanged pastes with interleaved attachments and whitespace", () => {
    const initial = '  intro\n\n<attached-image path="real.png" />\n\n<pasted-text index="2">\n<attached-image path="example.png" />\n</pasted-text>\n\n<attached-file path="real.txt" />\n\noutro  ';
    expect(editedMessageText(initial, splitAttachedImages(initial).display)).toBe(initial.trim());
  });

  it("keeps unchanged pasted blocks when typed text changes", () => {
    const initial = composeMessage("intro", [pasteAttachment('<attached-image path="example.png" />'), pasteAttachment("quoted statement")]);
    const draft = splitAttachedImages(initial).display.replace("intro", "updated");
    const sent = editedMessageText(initial, draft);
    expect(sent).toBe(initial.replace("intro", "updated"));
    expect(splitAttachedImages(sent).images).toEqual([]);
  });

  it("leaves an edited pasted block as typing and keeps other blocks wrapped", () => {
    const initial = composeMessage("intro", [pasteAttachment("first quote"), pasteAttachment("second quote")]);
    const draft = splitAttachedImages(initial).display.replace("first quote", "edited quote");
    expect(editedMessageText(initial, draft)).toBe('intro\n\nedited quote\n\n<pasted-text index="2">\nsecond quote\n</pasted-text>');
  });

  it("never restores an edited paste inside an earlier paste that contains its text", () => {
    const initial = composeMessage("intro", [pasteAttachment("alpha beta"), pasteAttachment("beta")]);
    const draft = splitAttachedImages(initial).display.replace(/beta$/, "gamma");
    expect(editedMessageText(initial, draft)).toBe('intro\n\n<pasted-text index="1">\nalpha beta\n</pasted-text>\n\ngamma');
  });

  it("restores repeated pasted blocks once each without nesting", () => {
    const initial = composeMessage("intro", [pasteAttachment("same quote"), pasteAttachment("same quote")]);
    const draft = splitAttachedImages(initial).display.replace("intro", "updated");
    expect(editedMessageText(initial, draft)).toBe(initial.replace("intro", "updated"));
  });
});

describe("pasteImageAttachment", () => {
  it("uses an injected uploader instead of posting the file", async () => {
    const file = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
    const attachment = await pasteImageAttachment(file, true, async () => ({
      path: "/tmp/shot.png",
      mime: "image/png",
      bytes: 3,
    }));
    expect(attachment).toMatchObject({
      kind: "image",
      path: "/tmp/shot.png",
      name: "shot.png",
      size: 3,
      mime: "image/png",
    });
  });

  it("still uploads a pathless paste for an engine that cannot read images inline", async () => {
    const file = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
    const attachment = await pasteImageAttachment(file, false, async () => ({
      path: "/tmp/shot.png",
      mime: "image/png",
      bytes: 3,
    }));
    expect(attachment).toMatchObject({ kind: "file", path: "/tmp/shot.png", name: "shot.png", size: 3 });
  });
});

describe("attachmentBasename", () => {
  it("takes the final path segment on POSIX and Windows separators", () => {
    expect(attachmentBasename("/a/b/c.png")).toBe("c.png");
    expect(attachmentBasename("C:\\a\\b\\c.png")).toBe("c.png");
  });

  it("turns only generated image names into same-origin preview URLs", () => {
    expect(attachmentImageUrl("/a/b/123e4567-e89b-12d3-a456-426614174000.png")).toBe(
      "/api/attachments/123e4567-e89b-12d3-a456-426614174000.png",
    );
    expect(attachmentImageUrl("C:\\a\\b\\photo.webp")).toBe("/api/attachments/photo.webp");
    expect(attachmentImageUrl("https://attacker.example/tracker.png?cookie=1")).toBeNull();
    expect(attachmentImageUrl("/a/b/payload.svg")).toBeNull();
    expect(attachmentImageUrl("/a/b/not%2Fan-image.png")).toBeNull();
  });
});

describe("isImageFile", () => {
  it("accepts the served image mimes and rejects others", () => {
    expect(isImageFile({ type: "image/png", size: 10 })).toBe(true);
    expect(isImageFile({ type: "image/jpeg", size: 10 })).toBe(true);
    expect(isImageFile({ type: "image/webp", size: 10 })).toBe(true);
    expect(isImageFile({ type: "image/svg+xml", size: 10 })).toBe(false);
    expect(isImageFile({ type: "text/plain", size: 10 })).toBe(false);
  });
});

describe("imageSupportForTargets", () => {
  const imageBot = { modelSelection: { instanceId: "claude" } };
  const textBot = { modelSelection: { instanceId: "grok" } };

  it("reports supported when every target supports images", () => {
    const instances = [{ instanceId: "claude", capabilities: { images: true } }];
    expect(imageSupportForTargets(instances, [imageBot])).toBe("supported");
  });

  it("reports unsupported for a known unsupported target", () => {
    const instances = [{ instanceId: "grok", capabilities: { images: false } }];
    expect(imageSupportForTargets(instances, [textBot])).toBe("unsupported");
  });

  it("reports unknown before instance details load", () => {
    expect(imageSupportForTargets([], [imageBot])).toBe("unknown");
  });

  it("keeps mixed groups unsupported when any known target refuses images", () => {
    const instances = [{ instanceId: "grok", capabilities: { images: false } }];
    expect(imageSupportForTargets(instances, [imageBot, textBot])).toBe("unsupported");
  });

  it("lets a picture no bot answers through", () => {
    expect(imageSupportForTargets([], [])).toBe("supported");
  });
});

describe("image attachment notice", () => {
  const copy = {
    unsupported: "Direct image attachments are not supported by this engine.",
    loading: "Engine details are still loading.",
  };

  it("does not blame the responder in the unsupported copy", () => {
    expect(copy.unsupported).not.toMatch(/responder/i);
  });

  it("returns the unsupported copy for a known refusal", () => {
    expect(imageSupportNotice("unsupported", copy)).toBe(copy.unsupported);
  });

  it("returns the loading copy while the engine is still hydrating", () => {
    expect(imageSupportNotice("unknown", copy)).toBe(copy.loading);
  });

  it("returns nothing when images are supported", () => {
    expect(imageSupportNotice("supported", copy)).toBeNull();
  });

  it("does not carry a notice into a different conversation", () => {
    const notice = { threadId: "pim", text: copy.unsupported };
    expect(visibleComposerNotice(notice, "pim")).toBe(copy.unsupported);
    expect(visibleComposerNotice(notice, "nova")).toBeNull();
    expect(visibleComposerNotice(null, "pim")).toBeNull();
  });
});

describe("composeMessage with files", () => {
  it("writes a Mac's file name in the letters people type", () => {
    const name = "회의록.pdf";
    expect(composeMessage("", [{ kind: "file", id: "f1", path: "/a/x.pdf", name: name.normalize("NFD"), size: 5, type: "application/pdf" }])).toContain(`name="${name}"`);
  });

  it("emits escaped name, size and type on attached-file", () => {
    const prompt = composeMessage("", [
      { kind: "file", id: "f1", path: "C:\\x\\a.mp4", name: 'a"<b>.mp4', size: 5, type: "video/mp4" },
    ]);
    expect(prompt).toBe('<attached-file path="C:\\x\\a.mp4" name="a&quot;&lt;b&gt;.mp4" size="5" type="video/mp4" />');
    expect(splitAttachedImages(prompt).files).toEqual([{ path: "C:\\x\\a.mp4", name: 'a"<b>.mp4', size: 5 }]);
  });
});

describe("big file intake", () => {
  type Fake = Pick<File, "name" | "size" | "type" | "text" | "arrayBuffer" | "lastModified">;
  const fake = (name: string, size: number, type = ""): Fake => ({
    name,
    size,
    type,
    lastModified: 7,
    text: async () => "",
    arrayBuffer: async () => {
      throw new Error("must not read");
    },
  });
  const intake = (files: Fake[]) =>
    intakeFiles(files, {
      t,
      allowImages: true,
      getPath: () => "",
    });

  it("turns pathless big files into upload chips, past 10 GB too", async () => {
    const meeting = fake("meeting.mp4", 1.6e9, "video/mp4");
    const docx = fake("plan.docx", 30 * 1024 * 1024);
    const huge = fake("huge.iso", 10 * 1024 ** 3 + 1);
    const out = await intake([meeting, docx, huge]);
    expect(out.attachments).toEqual([
      expect.objectContaining({ kind: "upload", name: "meeting.mp4", size: 1.6e9, type: "video/mp4", lastModified: 7, state: "uploading" }),
      expect.objectContaining({ kind: "upload", name: "plan.docx" }),
      expect.objectContaining({ kind: "upload", name: "huge.iso", size: 10 * 1024 ** 3 + 1 }),
    ]);
    expect(out.uploads.map((upload) => upload.file)).toEqual([meeting, docx, huge]);
    expect(out.uploads.map((upload) => upload.id)).toEqual(out.attachments.map((a) => a.id));
    expect(out.notice).toBeNull();
  });

  it("keeps an oversized image with a path as a file chip", async () => {
    const out = await intakeFiles([fake("big.png", 11 * 1024 * 1024, "image/png")], {
      t,
      allowImages: true,
      getPath: (file) => `C:\\pics\\${file.name}`,
    });
    expect(out.attachments).toEqual([expect.objectContaining({ kind: "file", path: "C:\\pics\\big.png", type: "image/png" })]);
    expect(out.uploads).toEqual([]);
  });

  it("sends a big picture with a path as its smaller copy and keeps the original's path", async () => {
    const out = await intakeFiles([fake("big.png", 13 * 1024 * 1024, "image/png")], {
      t,
      allowImages: true,
      getPath: (file) => `C:\\pics\\${file.name}`,
      shrunkPath: async () => "C:\\data\\attachments\\small.webp",
    });
    expect(out.attachments).toEqual([expect.objectContaining({ kind: "file", path: "C:\\pics\\big.png", preview: "C:\\data\\attachments\\small.webp" })]);
    const prompt = composeMessage("look", out.attachments);
    expect(prompt).toContain('<attached-image path="C:\\data\\attachments\\small.webp" />');
    expect(prompt).toContain('<attached-file path="C:\\pics\\big.png" name="big.png"');
    expect(splitAttachedImages(prompt)).toMatchObject({ display: "look", images: ["C:\\data\\attachments\\small.webp"], files: [] });
  });

  it("uploads a pathless big picture whole and marks it to shrink, but not a GIF", async () => {
    const png = fake("image (3).png", 13 * 1024 * 1024, "image/png");
    const jpeg = fake("camera.jpg", 6 * 1024 * 1024, "image/jpeg");
    const gif = fake("big.gif", 11 * 1024 * 1024, "image/gif");
    const out = await intake([png, jpeg, gif]);
    expect(out.attachments).toEqual([
      expect.objectContaining({ kind: "upload", name: "image (3).png", shrink: true }),
      expect.objectContaining({ kind: "upload", name: "camera.jpg", shrink: true }),
      expect.not.objectContaining({ shrink: true }),
    ]);
  });

  it("names the smaller copy of a pathless picture over 10 MB to a bot that opens files, and sends one below that whole", async () => {
    const png = fake("image (3).png", 13 * 1024 * 1024, "image/png");
    const { attachments } = await intakeFiles([png, fake("camera.jpg", 6 * 1024 * 1024, "image/jpeg")], { t, allowImages: false, getPath: () => "" });
    const [big, whole] = attachments as UploadAttachment[];
    expect(whole).toEqual(expect.not.objectContaining({ shrink: true }));
    expect(sendPicture(png as File, whole!)).toBeTypeOf("function");
    expect(sendPicture(png as File, big!)).toBeUndefined();
    const sent = uploadedFile(big!.id, { path: "C:\\Downloads\\Wink\\image (3).png", name: png.name, size: png.size, type: png.type, preview: "C:\\data\\attachments\\small.webp" }, "up-1", big!.picture);
    expect(composeMessage("", [sent])).toBe(`<attached-file path="C:\\Downloads\\Wink\\image (3).png" name="image (3).png" size="${png.size}" type="image/png" preview="C:\\data\\attachments\\small.webp" />`);
    expect(big!.shrink).toBe(true);
  });
});

describe("shrunkImagePath", () => {
  const big = new File([new Uint8Array(8)], "big.png", { type: "image/png" });

  it("saves the smaller copy under the picture's name and returns its path", async () => {
    const uploader = vi.fn(async (_file: File) => ({ path: "/data/attachments/x.webp" }));
    const path = await shrunkImagePath(big, async () => new Blob([new Uint8Array(3)], { type: "image/webp" }), uploader);
    expect(path).toBe("/data/attachments/x.webp");
    expect(uploader.mock.calls[0]![0]).toMatchObject({ name: "big.png", type: "image/webp", size: 3 });
  });

  it("gives nothing when the picture cannot be shrunk or saved", async () => {
    expect(await shrunkImagePath(big, async () => null)).toBeUndefined();
    expect(await shrunkImagePath(big, async () => new Blob(["x"]), async () => { throw new Error("413"); })).toBeUndefined();
  });
});

describe("upload chips in drafts", () => {
  const chip: UploadAttachment = {
    kind: "upload",
    id: "u1",
    uploadId: "0f0e0d0c-0b0a-4000-8000-000000000001",
    name: "meeting.mp4",
    size: 1.6e9,
    type: "video/mp4",
    lastModified: 7,
    sent: 8388608,
    state: "uploading",
  };

  it("accepts an upload chip and restores it as repick", () => {
    expect(isAttachment(chip)).toBe(true);
    const values: Record<string, string> = {};
    const store = { getItem: (key: string) => values[key] ?? null, setItem: (key: string, value: string) => void (values[key] = value) };
    store.setItem("omb-draft-attachments", JSON.stringify({ d1: [chip] }));
    expect(getDraftAttachments(store, "d1")).toEqual([{ ...chip, state: "repick" }]);
  });
});
