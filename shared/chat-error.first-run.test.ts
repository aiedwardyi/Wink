import { expect, it } from "vitest";

import { translate, type Translate } from "../src/lib/i18n";
import { chatErrorText } from "../src/lib/error-text";

const en: Translate = (key, vars) => translate("en", key, vars);
const ko: Translate = (key, vars) => translate("ko", key, vars);

it("gives an expired Claude trial a way forward before the user retries", () => {
  const raw = "Your Pro trial has expired.";
  const notice = chatErrorText(raw, "Mira", en);
  expect(notice?.raw).toBe(raw);
  expect(notice?.text).toMatch(/trial has ended.*(plan|billing).*another account/i);
  expect(notice?.text).not.toMatch(/payment/i);
  expect(notice).toMatchObject({ card: "final", link: "https://claude.ai/settings/billing" });
  expect(chatErrorText(raw, "Mira", ko)?.text).toMatch(/체험.*끝났.*다른 계정/);
});

it("explains how to change accounts when Google refused the account without a link", () => {
  const raw = "This account is not eligible for Antigravity.";
  const notice = chatErrorText(raw, "Mira", en, true);
  expect(notice?.raw).toBe(raw);
  expect(notice?.text).toMatch(/settings|connections|switch|another (google )?account/i);
  expect(notice?.text).toContain("Settings > Connections > Gemini");
  expect(chatErrorText(raw, "Mira", ko, true)?.text).toContain("설정 > 연결 > Gemini");
  expect(notice?.link).toBeUndefined();
});

it("says an organization turned Claude Code off instead of offering a retry", () => {
  const raw = "Your organization does not allow Claude Code for this account.";
  const notice = chatErrorText(raw, "Mira", en);
  expect(notice?.text).toMatch(/organization/i);
  expect(notice?.text).not.toContain("stopped before finishing");
  expect(notice).toMatchObject({ raw, card: "final" });
  expect(chatErrorText(raw, "Mira", ko)?.text).toContain("조직");
});
