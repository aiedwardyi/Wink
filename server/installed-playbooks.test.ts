import { describe, expect, it } from "vitest";

import { installedPlaybookInstructions, selectInstalledPlaybooks } from "./installed-playbooks.ts";

const playbooks = [
  {
    key: "brief",
    name: "Decision Brief",
    summary: "Make a decision",
    triggers: ["decision brief", "should we respond"],
    instructions: "Separate facts from hypotheses.",
  },
  {
    key: "outreach",
    name: "Safe Outreach",
    summary: "Write a reply",
    triggers: ["draft reply"],
    instructions: "Never send automatically.",
  },
];

describe("installed package playbooks", () => {
  it("selects only process guidance triggered by the current job", () => {
    expect(selectInstalledPlaybooks("Please make a competitor decision brief", playbooks).map((item) => item.key))
      .toEqual(["brief"]);
    expect(selectInstalledPlaybooks("Summarize this page", playbooks)).toEqual([]);
  });

  // each trigger before the message it is in, as people write it
  it.each([
    ["보고서", "보고서를 써 줘"], ["보고서", "어제 보고서에서는 뭐라고 했어?"], ["보고서", "보고서"], ["영수증", "영수증이랑 계산서 정리"], ["날씨", "날씨는?"],
    ["주간 보고", "주간 보고를 정리해줘"], ["고객의 소리", "고객의 소리를 모아줘"], ["종이", "종이를 주문해"], ["회의", "회의 잡아줘"], ["글", "SNS글을 써줘"],
    ["번역", "이 글 번역해줘"], ["요약", "회의 요약해 줘"], ["검토", "계약서 검토해주세요"], ["정리", "정리된 파일"], ["번역", "번역좀 해줘"], ["번역해줘", "이거 번역해 주세요"],
    ["구독해지", "구독해지하고 싶어"], ["건강", "건강해지고 싶어"], ["회의록 정리", "어제 회의록을 정리해줘"],
    ["pdf", "pdf파일로 바꿔줘"], ["pdf 변환", "이거 PDF를 변환해줘"], ["請求書", "請求書を作って"], ["議事録", "昨日の議事録をまとめて"], ["データ入力", "ﾃﾞｰﾀ入力を手伝って"],
    ["翻訳", "日本語に翻訳"], ["周报", "请写一份周报"], ["合同审查", "请做合同审查"], ["会议纪要", "整理会议纪要"],
    ["decision brief", "a Decision-Brief, please"], ["v2", "ship v2.0"], ["résumé", "polish my RÉSUMÉ"],
  ])("loads the playbook for %s on: %s", (trigger, text) => {
    expect(selectInstalledPlaybooks(text, [{ ...playbooks[0]!, triggers: ["nothing like it", trigger] }])).toHaveLength(1);
  });

  it.each([
    ["보고서", "오늘 날씨 어때?"], ["보고", "보고서를 써 줘"], ["급여", "급여일이 언제야?"], ["어린이", "어린 시절 이야기"], ["길이", "길을 알려줘"], ["pdf 변환", "PDF 열어줘"], ["구독해지", "뉴스레터를 구독하고 싶어"], ["특별할인", "오늘은 특별한 날이야"],
    ["請求書", "天気はどう？"], ["京都", "東京都の天気"], ["发票", "今天天气怎么样"], ["作业", "总结我的工作业绩"], ["和服", "介绍我们的产品和服务"],
    ["decision brief", "a decision briefcase"], ["decision brief", "보고서를 써 줘"], ["", "아무거나"], ["!!!", "뭐라고?!!!"], ["   ", "x"], ["🎉", "축하해 🎉"],
  ])("leaves the playbook for %s out of: %s", (trigger, text) => {
    expect(selectInstalledPlaybooks(text, [{ ...playbooks[0]!, triggers: [trigger] }])).toEqual([]);
  });

  it("renders package guidance inside an explicit non-authority boundary", () => {
    const rendered = installedPlaybookInstructions("Draft reply", playbooks);
    expect(rendered).toContain("<installed_package_playbooks>");
    expect(rendered).toContain("Never send automatically.");
    expect(rendered).toContain("do not grant tools");
    expect(rendered).not.toContain("Separate facts from hypotheses.");
  });
});
