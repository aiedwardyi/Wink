// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInThisContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

import { en, ko } from "../src/lib/i18n-catalog.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = readFileSync(join(ROOT, "public/pair.html"), "utf8");
const MARKUP = SOURCE.slice(SOURCE.indexOf("<main>"), SOURCE.indexOf("</main>") + "</main>".length);
const SCRIPT = SOURCE.slice(SOURCE.indexOf("<script>") + "<script>".length, SOURCE.indexOf("</script>"));

/** Runs public/pair.html at `url`; `answer` replies to its pairing request. */
function open(url, answer = () => new Promise(() => {})) {
  document.body.innerHTML = MARKUP;
  history.replaceState(null, "", url);
  vi.stubGlobal("fetch", vi.fn(answer));
  runInThisContext(SCRIPT);
  const $ = (id) => document.getElementById(id);
  return { help: $("help"), form: $("form"), status: $("status"), google: $("google"), code: $("code") };
}

/** Answers the Google start probe with `start` and the sign-in POST with `signIn`. */
function googlePc({ start = 204, signIn = () => new Response("{}", { status: 200 }) } = {}) {
  return async (url, init = {}) => {
    if (url === "/api/phone/google/start" && init.method === "HEAD") return new Response(null, { status: start });
    if (url === "/api/phone/google") return signIn(init);
    return new Promise(() => {});
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  document.body.innerHTML = "";
});

describe("pair page", () => {
  it.each(["abcdefghijklmnop", " abcdefghijklmnop ", "abcdefghijklmnop.old.test"])("ignores an old sign-in link using %s as the PC name", (name) => {
    vi.spyOn(location, "hostname", "get").mockReturnValue("abcdefghijklmnop.app.getwink.dev");
    open(`/pair?g=1&n=${encodeURIComponent(name)}`, googlePc());
    expect(document.getElementById("title").textContent).toBe("Opening Wink…");
  });

  it("reuses the enabled-button press pattern", () => {
    expect(SOURCE).toMatch(/button:active:not\(:disabled\)\s*\{[^}]*transform: scale\(0\.99\)/);
    expect(SOURCE).toContain("transition: filter 150ms, transform 150ms");
  });

  it("shows only its progress while the QR link pairs on its own", () => {
    const page = open("/pair#k=wkp_token");
    expect(page.status.textContent).toBe("Pairing...");
    expect(page.help.hidden).toBe(true);
    expect(page.form.hidden).toBe(true);
    expect(location.hash).toBe("");
  });

  it("asks for the 6 digit code when opened without a link", () => {
    const page = open("/pair");
    expect(page.help.hidden).toBe(false);
    expect(page.help.textContent).toContain("6 digit code");
    expect(page.help.textContent).toContain(`Settings, ${en["settings.section.devices"]}, ${en["settings.devices.otherWays"]}, ${en["settings.devices.getCode"]}.`);
    expect(page.form.hidden).toBe(false);
  });

  it("walks a Korean phone to the code the same way Settings names it", () => {
    localStorage.setItem("omb-locale", "ko");
    const page = open("/pair");
    expect(page.help.textContent).toContain(`${ko["settings.title"]} > ${ko["settings.section.devices"]} > ${ko["settings.devices.otherWays"]} > ${ko["settings.devices.getCode"]}`);
  });

  // The browser applies maxlength to a paste before the page's input handler sees it.
  const paste = (field, text) => {
    field.value = field.hasAttribute("maxlength") ? text.slice(0, field.maxLength) : text;
    field.dispatchEvent(new Event("input"));
  };
  const type = (field, text) => {
    for (const key of text) {
      if (field.hasAttribute("maxlength") && field.value.length >= field.maxLength) continue;
      field.value += key;
      field.dispatchEvent(new Event("input"));
    }
  };

  it.each(["123 456", "123-456", "123 - 456", " 123456 ", "1 2 3 4 5 6"])("fills all 6 digits from a pasted %j and pairs with them", async (text) => {
    const posted = [];
    const page = open("/pair", async (url, init = {}) => {
      if (url === "/api/phone/pair") return (posted.push(JSON.parse(init.body)), new Response("{}", { status: 200 }));
      return new Promise(() => {});
    });
    vi.spyOn(location, "replace").mockImplementation(() => {});
    paste(page.code, text);
    expect(page.code.value).toBe("123456");
    page.form.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0].credential).toBe("123456");
  });

  it.each([
    ["a chat's code", { ok: true, bot: "a&b" }, "/?bot=a%26b&thread=a%26b"],
    ["a code from Settings, or an older Wink", { ok: true }, "/"],
  ])("opens the right page after %s, scanned or typed", async (_from, answer, target) => {
    const went = vi.spyOn(location, "replace").mockImplementation(() => {});
    const pc = async (url) => (url === "/api/phone/pair" ? Response.json(answer) : new Promise(() => {}));
    open("/pair#k=wkp_token", pc);
    await vi.waitFor(() => expect(went).toHaveBeenCalledTimes(1));
    const page = open("/pair", pc);
    paste(page.code, "123456");
    page.form.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(went).toHaveBeenCalledTimes(2));
    expect(went.mock.calls).toEqual([[target], [target]]);
  });

  it("still stops typing at 6 digits", () => {
    const page = open("/pair");
    type(page.code, "1234567");
    expect(page.code.value).toBe("123456");
  });

  it.each([
    // Named as Settings names them, so the page cannot point at a place Settings no longer has.
    ["en", en, `Get a new code on your PC: Settings, ${en["settings.section.devices"]}, ${en["settings.devices.otherWays"]}, ${en["settings.devices.getCode"]}.`],
    ["ko", ko, `PC의 설정 > ${ko["settings.section.devices"]} > ${ko["settings.devices.otherWays"]} > ${ko["settings.devices.getCode"]}에서 새 코드를 받으세요.`],
  ])("sends a refused phone through Other ways to connect to Get Code for a new code (%s)", async (locale, catalog, next) => {
    localStorage.setItem("omb-locale", locale);
    for (const error of ["no-pairing", "too-many-attempts", "something-else"]) {
      const page = open("/pair#k=wkp_token", async () => new Response(JSON.stringify({ error }), { status: 409 }));
      await vi.waitFor(() => expect(page.status.className).toBe("status error"));
      // The PC shows Add a phone or Make a new code depending on its state, so name neither.
      expect(page.status.textContent, error).toContain(next);
      expect(page.status.textContent, error).not.toContain(catalog["settings.phoneAccess.addPhone"]);
      expect(page.help.hidden).toBe(false);
      expect(page.form.hidden).toBe(false);
    }
  });

  it("shows one Continue with Google button above the code field when the PC can take it", async () => {
    const page = open("/pair", googlePc());
    await vi.waitFor(() => expect(page.google.hidden).toBe(false));
    expect(page.google.textContent.trim()).toBe("Continue with Google");
    expect(page.google.compareDocumentPosition(page.code) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.querySelectorAll(".google")).toHaveLength(1);
    expect(page.form.hidden).toBe(false);
  });

  it("keeps the button hidden when the PC can't take a Google sign-in", async () => {
    const page = open("/pair", googlePc({ start: 409 }));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(page.google.hidden).toBe(true);
    expect(page.form.hidden).toBe(false);
  });

  it("goes to the start route from the button, and on its own with ?g=1", async () => {
    const assign = vi.spyOn(location, "assign").mockImplementation(() => {});
    const page = open("/pair", googlePc());
    await vi.waitFor(() => expect(page.google.hidden).toBe(false));
    expect(assign).not.toHaveBeenCalled();
    page.google.click();
    expect(assign).toHaveBeenCalledExactlyOnceWith("/api/phone/google/start");
    assign.mockClear();
    open("/pair?g=1", googlePc());
    await vi.waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith("/api/phone/google/start"));
    assign.mockClear();
    open("/pair?g=1", googlePc({ start: 409 }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(assign).not.toHaveBeenCalled();
  });

  it("draws none of its own sign-in on ?g=1 and hands to the Google sign-in page once", async () => {
    const assign = vi.spyOn(location, "assign").mockImplementation(() => {});
    const page = open("/pair?g=1&n=Home", googlePc());
    const title = document.getElementById("title");
    expect(title.textContent).toBe("Opening Home…");
    expect(title.querySelector(".spinner")).not.toBeNull();
    expect(title.textContent + page.status.textContent).not.toMatch(/sign in|pair/i);
    expect(page.help.hidden).toBe(true);
    expect(page.form.hidden).toBe(true);
    await vi.waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith("/api/phone/google/start"));
    expect(page.form.hidden).toBe(true);
    expect(page.google.hidden).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    ["en", "Google sign-in isn't ready on this PC yet. Use the code."],
    ["ko", "이 PC에서는 아직 Google 로그인을 사용할 수 없습니다. 코드를 사용하세요."],
  ])("says why after ?g=1 when the PC can't take a Google sign-in yet (%s)", async (locale, text) => {
    localStorage.setItem("omb-locale", locale);
    const page = open("/pair?g=1", googlePc({ start: 409 }));
    await vi.waitFor(() => expect(page.status.textContent).toBe(text));
    expect(page.status.className).toBe("status");
    expect(page.google.hidden).toBe(true);
    expect(page.form.hidden).toBe(false);
    const plain = open("/pair", googlePc({ start: 409 }));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(plain.status.textContent).toBe("");
  });

  it("reads and clears #g=, posts the token, then loads the app", async () => {
    const replace = vi.spyOn(location, "replace").mockImplementation(() => {});
    const posted = [];
    const page = open("/pair#g=id.token.sig", googlePc({ signIn: (init) => (posted.push(init), new Response("{}", { status: 200 })) }));
    expect(location.hash).toBe("");
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/"));
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ method: "POST", credentials: "same-origin" });
    expect(JSON.parse(posted[0].body)).toEqual({ credential: "id.token.sig", name: "Phone" });
    expect(page.status.textContent).toBe("");
  });

  it.each([
    ["en", "/pair?g=1", "Opening Wink…"],
    ["en", "/pair#g=id.token.sig&n=Home", "Opening Home…"],
    ["ko", "/pair?g=1&n=Home", "Home 여는 중…"],
    ["ko", "/pair#g=id.token.sig", "Wink 여는 중…"],
  ])("titles the automatic Google path Opening <PC name>… with no pairing words (%s %s)", async (locale, url, text) => {
    localStorage.setItem("omb-locale", locale);
    const assign = vi.spyOn(location, "assign").mockImplementation(() => {});
    const replace = vi.spyOn(location, "replace").mockImplementation(() => {});
    const page = open(url, googlePc());
    const title = document.getElementById("title");
    expect(title.textContent).toBe(text);
    expect(title.querySelector(".spinner")).not.toBeNull();
    await vi.waitFor(() => expect(url.includes("?g=1") ? assign : replace).toHaveBeenCalledOnce());
    expect(title.textContent).toBe(text);
    expect(page.status.textContent).not.toMatch(/pair|연결/i);
    expect(page.help.hidden).toBe(true);
    expect(page.form.hidden).toBe(true);
  });

  it("keeps Pair this phone and the green Paired line for a QR link", async () => {
    vi.spyOn(location, "replace").mockImplementation(() => {});
    const page = open("/pair#k=wkp_token", async () => new Response("{}", { status: 200 }));
    expect(document.getElementById("title").textContent).toBe("Pair this phone");
    await vi.waitFor(() => expect(page.status.textContent).toBe("Paired. Opening Wink..."));
    expect(page.status.className).toBe("status ok");
  });

  describe("on a glasses lens", () => {
    const GLASSES = "Mozilla/5.0 (Linux; Android 14; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Safari/537.36";
    const FOLDABLE = "Mozilla/5.0 (Linux; Android 14; SM-F956N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
    const DESKTOP = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
    const lens = (square, ua = GLASSES) => {
      vi.stubGlobal("matchMedia", (query) => ({ matches: square && query.includes("aspect-ratio"), media: query }));
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ua);
    };
    const glass = () => document.getElementById("glass");

    it.each(["en", "ko"])("keeps the PC code out of the glasses instructions (%s)", async (language) => {
      lens(true);
      localStorage.setItem("omb-locale", language);
      vi.spyOn(location, "hostname", "get").mockReturnValue("abcdefghijklmnop.app.getwink.dev");
      open("/pair?g=1&n=abcdefghijklmnop", googlePc({ start: 409 }));
      await vi.waitFor(() => expect(glass().hidden).toBe(false));
      expect(document.getElementById("g-text").textContent).not.toContain("abcdefghijklmnop");
    });
    afterEach(() => document.body.removeAttribute("class"));

    it.each([
      ["?g=1 when the PC can't take Google", "/pair?g=1", googlePc({ start: 409 })],
      ["a refused Google sign-in", "/pair#g=id.token.sig", googlePc({ signIn: () => new Response(JSON.stringify({ error: "wrong-account" }), { status: 403 }) })],
    ])("falls back to the glasses code screen after %s", async (_, url, answer) => {
      lens(true);
      const page = open(url, answer);
      await vi.waitFor(() => expect(glass().hidden).toBe(false));
      expect(document.body.classList.contains("glasses")).toBe(true);
      expect(page.form.hidden).toBe(true);
      expect(document.activeElement?.id).toBe("g-code");
    });

    it.each([
      ["?g=1 when the PC can't take Google", "/pair?g=1", googlePc({ start: 409 })],
      ["a refused Google sign-in", "/pair#g=id.token.sig", googlePc({ signIn: () => new Response(JSON.stringify({ error: "wrong-account" }), { status: 403 }) })],
    ])("keeps the phone form after %s on a phone", async (_, url, answer) => {
      lens(false, FOLDABLE);
      const page = open(url, answer);
      await vi.waitFor(() => expect(page.form.hidden).toBe(false));
      expect(glass().hidden).toBe(true);
      expect(document.body.classList.contains("glasses")).toBe(false);
    });

    it("shows the glasses code screen and lands on /glasses in the glasses web view", async () => {
      const replace = vi.spyOn(location, "replace").mockImplementation(() => {});
      lens(true);
      const page = open("/pair", googlePc());
      expect(glass().hidden).toBe(false);
      expect(page.form.hidden).toBe(true);
      open("/pair#k=wkp_token", async () => new Response("{}", { status: 200 }));
      await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/glasses"));
    });

    const cells = () => [...document.querySelectorAll(".g-group span")].map((cell) => cell.textContent).join("");
    const say = (text) => {
      const field = document.getElementById("g-code");
      field.value = text;
      field.dispatchEvent(new Event("input"));
    };

    // The lens moves its D-pad focus only onto what it can see: an opacity 0 field left the boxes out of reach (1.0.297).
    it("draws the field under the code boxes with no room for text, so the lens can land on it and no selection, voice mark or tap mark covers them", () => {
      const rule = SOURCE.match(/\.g-code input \{([^}]*)\}/)?.[1];
      expect(rule).toContain("padding-left: 100%;");
      expect(rule).toContain("caret-color: transparent;");
      expect(rule).not.toMatch(/opacity|visibility|display|font-size/);
      expect(SOURCE).toMatch(/\.g-code \{[^}]*-webkit-tap-highlight-color: transparent;/);
    });

    it("marks the first code box as selected on arrival, with the field focused", () => {
      lens(true);
      open("/pair", googlePc());
      expect(document.activeElement?.id).toBe("g-code");
      const [first, ...rest] = document.querySelectorAll(".g-group span");
      expect(first.classList.contains("next")).toBe(true);
      expect(rest.some((cell) => cell.classList.contains("next"))).toBe(false);
    });

    it("moves focus with the lens D-pad: any arrow to the field, Down to Connect once it shows", () => {
      lens(true);
      open("/pair", googlePc());
      const field = document.getElementById("g-code");
      const press = (key) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      field.blur();
      press("ArrowDown");
      expect(document.activeElement).toBe(field);
      say("123456");
      expect(document.activeElement?.id).toBe("g-pair");
      press("ArrowUp");
      expect(document.activeElement).toBe(field);
      press("ArrowDown");
      expect(document.activeElement?.id).toBe("g-pair");
    });

    it.each(["123456", "1 2 3 4 5 6", "123 456.", "one two three four five six", "won to three for five six", "SXUMBB. 123456"])(
      "fills the boxes from the dictated %j",
      (text) => {
        lens(true);
        open("/pair", googlePc());
        say(text);
        expect(cells()).toBe("123456");
        expect(document.getElementById("g-pair").hidden).toBe(false);
      },
    );

    it("keeps the cursor in the field until the voice keyboard is done with its words", () => {
      lens(true);
      open("/pair", googlePc());
      const field = document.getElementById("g-code");
      field.dispatchEvent(new Event("compositionstart"));
      say("one two three four five six");
      expect(cells()).toBe("123456");
      expect(document.activeElement).toBe(field);
      field.dispatchEvent(new Event("compositionend"));
      expect(document.activeElement?.id).toBe("g-pair");
    });

    it.each([
      ["en", `Wink on PC › ${en["settings.title"]} › ${en["settings.section.devices"]} › ${en["settings.devices.otherWays"]} › ${en["settings.devices.getCode"]}`, "That's the PC code. This step needs the 6 numbers."],
      ["ko", `PC의 Wink › ${ko["settings.title"]} › ${ko["settings.section.devices"]} › ${ko["settings.devices.otherWays"]} › ${ko["settings.devices.getCode"]}`, "PC 코드입니다. 이 단계에는 숫자 6자리가 필요합니다."],
    ])("names the PC's buttons to the 6 numbers and says a 6 letter code is the PC code (%s)", (locale, path, pcCode) => {
      localStorage.setItem("omb-locale", locale);
      lens(true);
      open("/pair", googlePc());
      const hint = document.getElementById("g-hint");
      expect(hint.textContent).toBe(path);
      say("SXUMBB.");
      expect(hint.textContent).toBe(pcCode);
      say("hello");
      expect(hint.textContent).toContain("“hello”");
    });

    // A square window alone is an unfolded foldable, a split-screen phone or a small desktop window.
    it.each([
      ["an unfolded foldable", FOLDABLE],
      ["a small desktop window", DESKTOP],
      ["an iPhone in split view", IPHONE],
    ])("keeps the phone form, Google and / on a square window in %s", async (_, ua) => {
      const replace = vi.spyOn(location, "replace").mockImplementation(() => {});
      lens(true, ua);
      const page = open("/pair", googlePc());
      await vi.waitFor(() => expect(page.google.hidden).toBe(false));
      expect(page.form.hidden).toBe(false);
      expect(glass().hidden).toBe(true);
      expect(document.body.classList.contains("glasses")).toBe(false);
      open("/pair#k=wkp_token", async () => new Response("{}", { status: 200 }));
      await vi.waitFor(() => expect(replace).toHaveBeenCalledOnce());
      expect(replace).toHaveBeenCalledWith("/");
    });
  });

  it("names a wrong account and offers the code field after a refused Google sign-in", async () => {
    for (const [error, text] of [["wrong-account", "Use the Google account this PC is signed in with."], ["nonce-mismatch", "Google sign-in did not work. Try again, or enter the 6 digit code."]]) {
      const page = open("/pair#g=id.token.sig", googlePc({ signIn: () => new Response(JSON.stringify({ error }), { status: 403 }) }));
      await vi.waitFor(() => expect(page.status.className).toBe("status error"));
      expect(page.status.textContent).toBe(text);
      expect(page.form.hidden).toBe(false);
    }
  });
});

describe("pair page for the Wink app", () => {
  const KEY = "A".repeat(42) + "w";
  const CODE = "C".repeat(42) + "w";

  it("carries the app's key and port to the Google start, and drops a malformed or partial one", async () => {
    const assign = vi.spyOn(location, "assign").mockImplementation(() => {});
    const heads = [];
    const answer = async (url, init = {}) => (init.method === "HEAD" ? (heads.push(url), new Response(null, { status: 204 })) : new Promise(() => {}));
    open(`/pair?g=1&app=${KEY}&port=51234`, answer);
    await vi.waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(`/api/phone/google/start?app=${KEY}&port=51234`));
    expect(heads).toEqual([`/api/phone/google/start?app=${KEY}&port=51234`]);
    for (const query of ["app=x%26y&port=51234", `app=${KEY}`, `app=${KEY}&port=0`, `app=${KEY}&port=1%26x`]) {
      assign.mockClear();
      open(`/pair?g=1&${query}`, answer);
      await vi.waitFor(() => expect(assign, query).toHaveBeenCalledExactlyOnceWith("/api/phone/google/start"));
    }
  });

  it("takes the code to the app's loopback and stays put, instead of loading the PC in this tab", async () => {
    const assign = vi.spyOn(location, "assign").mockImplementation(() => {});
    const replace = vi.spyOn(location, "replace").mockImplementation(() => {});
    const page = open("/pair#g=id.token.sig&n=Home", googlePc({ signIn: () => Response.json({ ok: true, app: { port: 51234, code: CODE } }) }));
    await vi.waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(`http://127.0.0.1:51234/?code=${CODE}`));
    const title = document.getElementById("title");
    expect(title.querySelector(".spinner")).toBeNull();
    expect(title.textContent).toBe("Opening Home…");
    expect(replace).not.toHaveBeenCalled();
    expect(page.status.textContent).toBe("");
    expect(page.form.hidden).toBe(true);
  });

  it("keeps the app's key and port through a failed Google return, so trying again still signs the app in", async () => {
    const assign = vi.spyOn(location, "assign").mockImplementation(() => {});
    const limited = googlePc({ signIn: () => Response.json({ error: "rate-limited" }, { status: 429 }) });
    const ready = async (url, init = {}) => (init.method === "HEAD" ? new Response(null, { status: 204 }) : new Promise(() => {}));
    open(`/pair?g=1&app=${KEY}&port=51234`, ready);
    await vi.waitFor(() => expect(assign).toHaveBeenCalledOnce());
    assign.mockClear();
    let page = open("/pair#g=id.token.sig&n=Home", async (url, init = {}) => (init.method === "HEAD" ? new Response(null, { status: 204 }) : limited(url, init)));
    await vi.waitFor(() => expect(page.google.hidden).toBe(false));
    page.google.click();
    expect(assign).toHaveBeenCalledExactlyOnceWith(`/api/phone/google/start?app=${KEY}&port=51234`);
    // A later visit of its own is the browser's sign-in again.
    assign.mockClear();
    open("/pair", ready);
    page = open("/pair#g=id.token.sig&n=Home", async (url, init = {}) => (init.method === "HEAD" ? new Response(null, { status: 204 }) : limited(url, init)));
    await vi.waitFor(() => expect(page.google.hidden).toBe(false));
    page.google.click();
    expect(assign).toHaveBeenCalledExactlyOnceWith("/api/phone/google/start");
  });

  it("offers a fresh app sign-in when the successful Google return loses its body", async () => {
    const assign = vi.spyOn(location, "assign").mockImplementation(() => {});
    const replace = vi.spyOn(location, "replace").mockImplementation(() => {});
    const start = `/api/phone/google/start?app=${KEY}&port=51234`;
    const answer = vi.fn(async (url, init) => {
      if (url === start && init.method === "HEAD") return new Response(null, { status: 204 });
      const body = new ReadableStream({ start: (stream) => stream.error(new TypeError("connection closed")) });
      return new Response(body, { status: 200 });
    });
    open(`/pair?g=1&app=${KEY}&port=51234`, answer);
    await vi.waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(start));
    assign.mockClear();
    answer.mockClear();
    const page = open("/pair#g=id.token.sig&n=Home", answer);
    await vi.waitFor(() => expect(replace.mock.calls.length > 0 || !page.google.hidden).toBe(true));
    expect(replace).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(answer.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
    expect(page.status.className).toBe("status error");
    expect(page.google.hidden).toBe(false);
    page.google.click();
    expect(assign).toHaveBeenCalledExactlyOnceWith(start);
  });

  it("clears the Google fragment and delivers the callback when tab storage is unavailable", async () => {
    vi.stubGlobal("sessionStorage", {
      getItem() { throw new DOMException("disabled", "SecurityError"); },
      removeItem() { throw new DOMException("disabled", "SecurityError"); },
    });
    const assign = vi.spyOn(location, "assign").mockImplementation(() => {});
    open("/pair#g=id.token.sig&n=Home", googlePc({ signIn: () => Response.json({ ok: true, app: { port: 51234, code: CODE } }) }));
    expect(location.hash).toBe("");
    await vi.waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(`http://127.0.0.1:51234/?code=${CODE}`));
  });

  it("goes nowhere but its own error for a malformed app answer", async () => {
    const assign = vi.spyOn(location, "assign").mockImplementation(() => {});
    for (const app of [{ port: "51234", code: CODE }, { port: 51234, code: "x/y" }, { port: 0, code: CODE }, { port: 51234 }, true]) {
      const page = open("/pair#g=id.token.sig&n=Home", googlePc({ signIn: () => Response.json({ ok: true, app }) }));
      await vi.waitFor(() => expect(page.status.className).toBe("status error"));
      expect(assign).not.toHaveBeenCalled();
    }
  });
});
