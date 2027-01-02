import { describe, expect, it } from "vitest";
import { startFocusRing } from "@/lib/focus-ring";
import { paint, PLAYWRIGHT } from "./paint.test-dom";

const page = `
  <div class="p-8">
    <div tabindex="0" id="row" class="group focus-visible:ring-2">
      Message <span class="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">Reply</span>
    </div>
    <button id="next">Next</button>
    <div class="pane-rail-item"><button role="tab" tabindex="0">Tab</button><button class="show-pane-tab-close">X</button></div>
    <div id="open" tabindex="0" role="button">Open</div>
    <dialog><h2>Delete message?</h2><button>Cancel</button><button>Save</button></dialog>
  </div>`;

async function open(engine: "chromium" | "webkit", hasTouch = false) {
  const tab = await paint(page, { engine, hasTouch, reducedMotion: "reduce" });
  await tab.goto("http://wink.test/");
  await tab.evaluate(startFocusRing);
  await tab.evaluate(() => {
    const trigger = document.getElementById("open")!;
    trigger.onclick = () => document.querySelector("dialog")!.showModal();
    trigger.onkeydown = (event) => { if (event.key === "Enter" || event.key === "F2" || event.ctrlKey && event.key === "k") trigger.click(); };
    document.getElementById("row")!.onkeydown = (event) => {
      if (event.key === "ArrowRight") document.getElementById("next")!.focus();
    };
  });
  const focus = () => tab.evaluate(() => {
    const el = document.activeElement!;
    const style = getComputedStyle(el);
    return { id: el.id, outline: style.outlineStyle, shadow: style.boxShadow };
  });
  return { tab, focus };
}

const plain = { id: "row", outline: "none", shadow: "none" };

describe.skipIf(!PLAYWRIGHT).each(["chromium", "webkit"] as const)("%s focus rings", (engine) => {
  it.each(["click", "tap"] as const)("keeps a %s quiet until a key moves focus", async (action) => {
    const { tab, focus } = await open(engine, action === "tap");
    for (const key of ["Escape", "a", "Shift", "Control", "Alt", "ArrowDown", "Enter", "Space"]) {
      await tab.locator("#row")[action]();
      await tab.keyboard.press(key);
      expect.soft(await focus(), key).toEqual(plain);
    }
    await tab.keyboard.press("ArrowRight");
    expect(await focus()).toMatchObject({ id: "next", outline: "solid" });
    await tab.keyboard.press("Shift+Tab");
    expect(await focus()).toMatchObject({ id: "row", outline: "solid" });
    expect((await focus()).shadow).not.toBe("none");
    await tab.locator("#row")[action]();
    expect(await focus()).toEqual(plain);
  });

  it("drops the message actions and tab close button when the mouse leaves", async () => {
    const { tab } = await open(engine);
    for (const [target, extra] of [["#row", "span"], ["[role=tab]", ".show-pane-tab-close"]]) {
      await tab.locator(target).click();
      const opacity = () => tab.locator(extra).evaluate((el: Element) => getComputedStyle(el).opacity);
      expect(await opacity()).toBe("1");
      await tab.mouse.move(1, 1);
      await tab.keyboard.press("Escape");
      expect.soft(await opacity()).toBe("0");
      await tab.keyboard.press("Tab");
      await tab.keyboard.press("Shift+Tab");
      expect(await opacity()).toBe("1");
    }
  });

  it.skipIf(engine === "webkit")("styles only what has the focus, not the whole page, on a press after a key", async () => {
    const { tab, focus } = await open(engine);
    await tab.evaluate(() => {
      const rows = Array.from({ length: 1_000 }, () => document.getElementById("row")!.cloneNode(true) as HTMLElement);
      for (const row of rows) row.removeAttribute("id");
      document.body.append(...rows);
    });
    const cdp = await tab.context().newCDPSession(tab);
    const events: { name: string; args: { elementCount?: number } }[] = [];
    cdp.on("Tracing.dataCollected", ({ value }: { value: typeof events }) => events.push(...value));
    const styled = async (act: () => Promise<unknown>) => {
      events.length = 0;
      await cdp.send("Tracing.start", { categories: "devtools.timeline", transferMode: "ReportEvents" });
      await act();
      const done = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve));
      await cdp.send("Tracing.end");
      await done;
      return Math.max(...events.map(({ name, args }) => name === "UpdateLayoutTree" ? args.elementCount ?? 0 : 0));
    };
    await tab.locator("#row").click();
    for (let turn = 0; turn < 2; turn += 1) {
      expect(await styled(() => tab.keyboard.press("Tab"))).toBeLessThan(50);
      expect(await focus()).toMatchObject({ id: "next", outline: "solid" });
      expect(await styled(() => tab.locator("#row").click())).toBeLessThan(50);
      expect(await focus()).toEqual(plain);
    }
  });

  it("uses the gesture that opened the dialog when a click left focus elsewhere", async () => {
    const { tab, focus } = await open(engine);
    await tab.evaluate(() => { document.getElementById("open")!.onmousedown = (event) => event.preventDefault(); });
    await tab.keyboard.press("Tab");
    expect(await focus()).toMatchObject({ id: "row", outline: "solid" });
    await tab.locator("#open").click();
    await tab.keyboard.press("Escape");
    await tab.locator("#row:focus").waitFor();
    expect(await focus()).toEqual(plain);
  });

  it("returns to the button without a ring after a right-click on its label and an arrow in its menu", async () => {
    const { tab, focus } = await open(engine);
    await tab.evaluate(() => {
      const button = document.getElementById("next")!;
      const label = document.createElement("span");
      label.textContent = button.textContent;
      button.replaceChildren(label);
      const menu = document.querySelector("dialog")!;
      const [first, last] = menu.querySelectorAll("button");
      button.onmousedown = (event) => event.preventDefault();
      button.oncontextmenu = (event) => {
        event.preventDefault();
        menu.open = true;
        first!.focus();
      };
      menu.onkeydown = (event) => {
        if (event.key === "ArrowDown") last!.focus();
        if (event.key !== "Escape") return;
        menu.close();
        button.focus();
      };
    });
    await tab.locator("#next span").click({ button: "right" });
    await tab.keyboard.press("ArrowDown");
    expect(await focus()).toMatchObject({ outline: "solid" });
    await tab.keyboard.press("Escape");
    expect(await focus()).toMatchObject({ id: "next", outline: "none" });
  });

  it("leaves no ring on a message after a right-click and Escape, and keeps it for Shift+F10", async () => {
    const { tab, focus } = await open(engine);
    await tab.evaluate(() => {
      const message = document.getElementById("row")!;
      const menu = document.querySelector("dialog")!;
      message.tabIndex = -1;
      message.className = "outline-none";
      const show = () => { menu.open = true; menu.querySelector("button")!.focus(); };
      message.oncontextmenu = (event) => { event.preventDefault(); show(); };
      message.onkeydown = (event) => { if (event.shiftKey && event.key === "F10") { event.preventDefault(); show(); } };
      window.addEventListener("keydown", (event) => {
        if (event.key !== "Escape") return;
        menu.close();
        message.focus();
      });
    });
    await tab.locator("#row").click({ button: "right" });
    await tab.keyboard.press("Escape");
    expect(await focus()).toEqual(plain);
    await tab.keyboard.press("Shift+F10");
    await tab.keyboard.press("Escape");
    expect(await focus()).toMatchObject({ id: "row", outline: "solid" });
  });

  it("keeps a drag that ends on another control quiet across a modifier key", async () => {
    const { tab, focus } = await open(engine);
    await tab.evaluate(() => {
      const next = document.getElementById("next")!;
      next.onpointerup = () => next.focus();
    });
    await tab.locator("#row").hover();
    await tab.mouse.down();
    await tab.locator("#next").hover();
    await tab.keyboard.press("Shift");
    await tab.mouse.up();
    await tab.keyboard.press("a");
    expect(await focus()).toMatchObject({ id: "next", outline: "none" });
  });

  it("keeps a native drop quiet when the browser skips pointerup", async () => {
    const { tab, focus } = await open(engine);
    await tab.evaluate(() => {
      const row = document.getElementById("row")!;
      const next = document.getElementById("next")!;
      row.draggable = true;
      row.ondragstart = (event) => event.dataTransfer!.setData("text/plain", "Message");
      next.ondragover = (event) => event.preventDefault();
      next.ondrop = (event) => { event.preventDefault(); next.focus(); };
    });
    await tab.locator("#row").hover();
    await tab.mouse.down();
    const box = await tab.locator("#next").boundingBox();
    await tab.mouse.move(box.x + 2, box.y + 2, { steps: 7 });
    await tab.keyboard.press("Shift");
    await tab.mouse.move(box.x + 5, box.y + 5, { steps: 2 });
    await tab.mouse.up();
    await tab.keyboard.press("Escape");
    expect(await focus()).toMatchObject({ id: "next", outline: "none" });
  });

  it("keeps a hover that moves focus quiet after typing", async () => {
    const { tab, focus } = await open(engine);
    await tab.evaluate(() => {
      const next = document.getElementById("next")!;
      next.onpointerenter = () => next.focus();
    });
    await tab.locator("#row").click();
    await tab.keyboard.press("a");
    await tab.locator("#next").hover();
    expect(await focus()).toMatchObject({ id: "next", outline: "none" });
  });

  it("does not revive a keyboard ring on hover after Escape", async () => {
    const { tab, focus } = await open(engine);
    await tab.evaluate(() => {
      const row = document.getElementById("row")!;
      row.onpointerenter = () => row.focus();
    });
    await tab.keyboard.press("Tab");
    await tab.keyboard.press("Tab");
    await tab.locator("#next").click();
    await tab.keyboard.press("Escape");
    await tab.locator("#row").hover();
    expect(await focus()).toEqual(plain);
  });

  it("keeps the clicked row quiet if Escape refocuses it after typing", async () => {
    const { tab, focus } = await open(engine);
    await tab.evaluate(() => {
      const row = document.getElementById("row")!;
      row.onkeydown = (event) => {
        if (event.key !== "Escape") return;
        row.blur();
        row.focus();
      };
    });
    await tab.locator("#row").click();
    await tab.keyboard.press("a");
    await tab.keyboard.press("Escape");
    expect(await focus()).toEqual(plain);
  });

  it.each(["click", "Enter"])("remembers %s when the dialog leaves focus on its opener", async (action) => {
    const { tab, focus } = await open(engine);
    await tab.evaluate(() => {
      const trigger = document.getElementById("open")!;
      const dialog = document.createElement("div");
      dialog.role = "dialog";
      const field = document.createElement("input");
      field.id = "name";
      dialog.append(field);
      trigger.onclick = () => trigger.after(dialog);
      dialog.onkeydown = (event) => {
        if (event.key !== "Escape") return;
        dialog.remove();
        trigger.focus();
      };
    });
    if (action === "click") {
      await tab.locator("#open").click();
      await tab.keyboard.press("Tab");
    } else {
      await tab.locator("#open").focus();
      await tab.keyboard.press("Enter");
      await tab.locator("#name").click();
    }
    expect(await focus()).toMatchObject({ id: "name" });
    await tab.keyboard.press("Escape");
    expect(await focus()).toMatchObject({ id: "open", outline: action === "click" ? "none" : "solid" });
  });

  it("keeps the keyboard ring if the mouse moves while a dialog closes", async () => {
    const { tab, focus } = await open(engine);
    await tab.evaluate(() => {
      document.querySelector("dialog")!.oncancel = (event) => event.preventDefault();
    });
    await tab.locator("#open").focus();
    await tab.keyboard.press("Enter");
    await tab.keyboard.press("Escape");
    await tab.locator("dialog h2").hover();
    await tab.evaluate(() => document.querySelector("dialog")!.close());
    expect(await focus()).toMatchObject({ id: "open", outline: "solid" });
  });

  it.each(["button", "h2"])("keeps the keyboard ring when clicking a %s in a dialog nested in its opener", async (tag) => {
    const { tab, focus } = await open(engine);
    await tab.evaluate(() => {
      const row = document.getElementById("row")!;
      const dialog = document.querySelector("dialog")!;
      row.append(dialog);
      row.onkeydown = (event) => { if (event.key === "F2") dialog.showModal(); };
    });
    await tab.keyboard.press("Tab");
    await tab.keyboard.press("F2");
    await tab.locator(`dialog ${tag}`).first().click();
    await tab.keyboard.press("Escape");
    await tab.locator("#row:focus").waitFor();
    expect(await focus()).toMatchObject({ id: "row", outline: "solid" });
  });

  it.each(["Enter", "F2", "Control+k"])("restores the opener's ring after %s even when input changes inside a dialog", async (key) => {
    const { tab, focus } = await open(engine);
    await tab.locator("#open").click();
    await tab.keyboard.press("Tab");
    await tab.keyboard.press("Escape");
    await tab.locator("#open:focus").waitFor();
    expect.soft(await focus()).toMatchObject({ id: "open", outline: "none" });
    await tab.keyboard.press(key);
    await tab.locator("dialog button").first().click();
    await tab.keyboard.press("Escape");
    await tab.locator("#open:focus").waitFor();
    expect(await focus()).toMatchObject({ id: "open", outline: "solid" });
  });
});
