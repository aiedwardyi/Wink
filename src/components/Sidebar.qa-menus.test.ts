import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { en, ko } from "@/lib/i18n-catalog";

const here = dirname(fileURLToPath(import.meta.url));
const sidebar = readFileSync(join(here, "Sidebar.tsx"), "utf8");

describe("bot list menu", () => {
  it("gives every plus-menu action the shared hover and focus surface", () => {
    const start = sidebar.indexOf('dispatch({ type: "newBot" })');
    const menu = sidebar.slice(start, sidebar.indexOf("</Presence>", start));
    expect(menu.match(/MENU_ITEM_HOVER/g)).toHaveLength(6);
  });

  it("says Make a copy and uses complete section labels", () => {
    expect(en["chrome.duplicate"]).toBe("Make a copy");
    expect(ko["chrome.duplicate"]).toBe("사본 만들기");
    expect(en["chrome.moveToSection"]).toBe("Move to section");
    expect(ko["chrome.moveToSection"]).toBe("분류로 이동");
    expect(ko["chrome.moveToContext"]).toBe("분류로 이동");
    expect(ko["chrome.newContextName"]).toBe("새 분류 이름");
    expect(ko["chrome.removeFromContext"]).toBe("분류에서 제거");
    expect(en["chrome.newContextName"]).toBe("New section name");
    expect(en["chrome.removeFromContext"]).toBe("Remove from section");
    expect(en["chrome.newSection"]).toBe("New section");
    expect(ko["chrome.newSection"]).toBe("새 분류");
    expect(sidebar).toContain('t("chrome.newSection")');

    expect(sidebar).not.toContain("writeText(bot.threadId)");
  });

  it("opens Account from the profile and Settings from the gear", () => {
    const start = sidebar.indexOf("data-sidebar-profile-row");
    const row = sidebar.slice(start, sidebar.indexOf("{menu &&", start));
    const profile = row.indexOf('section: "account"');
    const gear = row.indexOf('dispatch({ type: "toggleAppSettings", open: true })');
    expect(profile).toBeGreaterThan(-1);
    expect(gear).toBeGreaterThan(profile);
  });
});
