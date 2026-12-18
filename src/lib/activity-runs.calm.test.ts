import { describe, expect, it } from "vitest";
import { translate, type LocaleId } from "@/lib/i18n";
import { localizeServerLine, serverLineRaw } from "./activity-runs";

const REPEAT = 'Same call repeated 4× \u2014 terminal_send: {"pane":"main","text":"npm test"} \u2014 it may be stuck';
const BUSY = "(couldn't start that bot: the bot is already working - interrupt it first)";
const TIMEOUT = "(timed out waiting for the bot to reply)";
const AWAY = "Skipped while you were away: rm -rf build";
const RETRY = "retrying \u2014 attempt 2/5 in 8s \u2014 rate_limited";
const line = (locale: LocaleId, name: string, names = {}) => localizeServerLine(name, (key, vars) => translate(locale, key, vars), names);

describe("calm activity lines", () => {
  it.each([
    ["en", REPEAT, { bot: "RAG" }, "RAG keeps repeating the same step. It may be stuck, so you can check on it or stop it."],
    ["ko", REPEAT, { bot: "RAG" }, "RAG 봇이 같은 단계를 계속 반복하고 있어요. 멈춰 있을 수 있으니 확인하거나 멈출 수 있어요."],
    ["en", BUSY, { peer: "RAG" }, "@RAG is busy with something else, so it couldn't take this."],
    ["ko", BUSY, { peer: "RAG" }, "@RAG 봇이 다른 일을 하고 있어서 지금은 받을 수 없어요."],
    ["en", TIMEOUT, { peer: "RAG" }, "@RAG didn't answer in time."],
    ["ko", TIMEOUT, { peer: "RAG" }, "@RAG 봇이 제시간에 답하지 않았어요."],
    ["en", AWAY, { bot: "RAG" }, "RAG skipped one step while you were away because it needed your OK."],
    ["ko", AWAY, { bot: "RAG" }, "자리를 비운 동안 RAG 봇이 확인이 필요한 단계 하나를 건너뛰었어요."],
    ["en", RETRY, { engine: "Claude" }, "Claude is busy. Trying again in 8 sec (2 of 5)."],
    ["ko", RETRY, { engine: "Claude" }, "Claude 쪽이 바빠요. 8초 뒤에 다시 시도해요 (2/5)."],
  ] as const)("%s: %s", (locale, name, names, expected) => {
    expect(line(locale, name, names)).toBe(expected);
  });

  it("reads well when the row does not name the bot or the AI", () => {
    expect(line("en", REPEAT)).toBe("This bot keeps repeating the same step. It may be stuck, so you can check on it or stop it.");
    expect(line("ko", REPEAT)).toBe("이 봇이 같은 단계를 계속 반복하고 있어요. 멈춰 있을 수 있으니 확인하거나 멈출 수 있어요.");
    expect(line("en", TIMEOUT)).toBe("This bot didn't answer in time.");
    expect(line("ko", RETRY)).toBe("이 AI 쪽이 바빠요. 8초 뒤에 다시 시도해요 (2/5).");
  });

  it("keeps the tool, the command and the reason code for Details, and leaves other start failures alone", () => {
    expect([REPEAT, AWAY, RETRY].map(serverLineRaw)).toEqual([REPEAT, AWAY, RETRY]);
    expect(serverLineRaw(TIMEOUT)).toBeUndefined();
    const other = "(couldn't start that bot: provider process exited before the reader turn could start)";
    expect(line("en", other)).toBe(other);
  });
});
