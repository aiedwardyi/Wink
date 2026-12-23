import "./ProfileFields.test-dom.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { applyLocale } from "@/lib/i18n";
import type { Message } from "@/state/store";
import { ActivityStep } from "./ActivityRun";

const plain = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const outside = (html: string) => plain(html.replace(/<details[\s\S]*?<\/details>/g, ""));
const inside = (html: string) => [...html.matchAll(/<details[\s\S]*?<\/details>/g)].map((m) => plain(m[0])).join("\n");

const REPEAT = 'Same call repeated 4× \u2014 terminal_send: {"pane":"main"} \u2014 it may be stuck';
const row = (name: string, extra: Partial<Message> = {}): Message => ({ id: "r", role: "bot", kind: "activity", at: 1, tool: { name, ok: false }, ...extra });

afterEach(() => applyLocale("en"));

describe("the repeat watcher line", () => {
  it.each([
    ["en", "연구 도우미 RAG keeps repeating the same step. It may be stuck, so you can check on it or stop it."],
    ["ko", "연구 도우미 RAG 봇이 같은 단계를 계속 반복하고 있어요. 멈춰 있을 수 있으니 확인하거나 멈출 수 있어요."],
  ] as const)("says it calmly in %s and folds the tool and its inputs into Details", (locale, expected) => {
    applyLocale(locale);
    const html = renderToStaticMarkup(createElement(ActivityStep, { message: row(REPEAT, { from: { botId: "b", name: "연구 도우미 RAG", color: "blue" } }) }));
    expect(outside(html)).toContain(expected);
    expect(outside(html)).not.toContain("terminal_send");
    expect(inside(html)).toContain('terminal_send: {"pane":"main"}');
    expect(html).not.toMatch(/<details[^>]*\bopen\b/);
  });
});
