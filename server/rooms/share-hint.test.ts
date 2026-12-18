import { expect, it } from "vitest";

import { catalogs } from "../../src/lib/i18n-catalog.ts";
import { SHARED_LINES } from "./share.ts";

it.each(["en", "ko"] as const)("says how much earlier chat an invite carries (%s)", (locale) => {
  for (const key of ["teamRoom.codeHint", "teamRoom.shortCodeHint"] as const) {
    expect(catalogs[locale][key]).toContain(String(SHARED_LINES));
    expect(catalogs[locale][key]).not.toMatch(/whole chat|채팅 전체/);
  }
});
