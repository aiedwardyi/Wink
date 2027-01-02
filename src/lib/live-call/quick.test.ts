import { describe, expect, it } from "vitest";
import { OpenLines, afterCancel, amends, callsOff, takesBack } from "./quick";

describe("calling something off", () => {
  it.each(["취소해 줘", "취소해 주세요", "하지 마세요", "신경 쓰지 마세요", "그만해 주세요", "Please cancel that."])("takes %s as a cancel in an OpenAI call only", text => {
    expect(callsOff(text)).toBe(true);
    expect(takesBack(text)).toBe(false);
  });

  it.each(["Cancel that.", "Never mind.", "No.", "취소해요.", "하지 마.", "됐어."])("takes %s as a cancel in every call", text => {
    expect(callsOff(text)).toBe(true);
    expect(takesBack(text)).toBe(true);
  });

  it("keeps the words for the bot at the end of a Gemini call", () => {
    for (const text of ["Translate this into English. 하지 마세요.", "Book the room. Please cancel."]) {
      const lines = new OpenLines();
      lines.add(1, text);
      expect(lines.text()).toBe(text);
    }
    const lines = new OpenLines(callsOff);
    lines.add(1, "Book the room. Please cancel.");
    expect(lines.text()).toBe("");
  });

  it.each([
    ["Cancel that open Maps", "open Maps"], ["Scratch that open Maps", "open Maps"], ["아니 취소해 줘 지도 열어 줘", "지도 열어 줘"],
    ["Cancel that and book a room", "book a room"],
  ])("takes %s as a cancel and a new order", (text, order) => {
    expect(afterCancel(text)).toBe(order);
    expect(amends(text)).toBe(true);
  });

  it.each(["Cancel that meeting on Friday", "Cancel that order for Friday", "Cancel that call with Sam", "금요일 회의 취소해 줘", "취소해 줘 금요일 회의", "취소 방법 알려 줘"])("keeps %s a request", text => {
    expect(callsOff(text)).toBe(false);
    expect(takesBack(text)).toBe(false);
    expect(afterCancel(text)).toBe("");
    expect(amends(text)).toBe(false);
  });
});
