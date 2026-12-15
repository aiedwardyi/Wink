export const pickerBrands = new Map([["gemini", "antigravityAgent"], ["grokAgent", "grokAgent"], ["muse", "museAgent"]]);

export type HelperRecord = {
  childThreadId?: string | null;
  providerInstanceId?: string;
  modelLabel?: string | null;
  replyActive?: boolean;
  failedAt?: number | null;
  title: string;
  driver: string;
  model: string | null;
  state: "starting" | "working" | "waiting" | "done" | "failed" | "ended";
  prompt: string | null;
  progress: string | null;
  result: string | null;
};

type Row = { id: string; kind: string; at: number; helper?: HelperRecord };

// The list and avatar have the same lifetime. The original launches stay
// available to the chat after their rows disappear from the list.
export function listedHelpers(rows: Row[], history?: Row[]) {
  let lastMessage = 0;
  const launches = new Map<string, Row>();
  function observe(row: Row) {
    if (row.helper) launches.set(row.id, row);
    else if (row.kind === "text") lastMessage = Math.max(lastMessage, row.at);
  }
  history?.forEach(observe);
  rows.forEach(observe);
  const listed = new Set<string>();
  for (const [id, { helper, at }] of launches) {
    if (!helper) continue;
    if (helper.state === "failed" && lastMessage > (helper.failedAt ?? at)) continue;
    if ((helper.state === "done" || helper.state === "ended") && !helper.replyActive) continue;
    listed.add(id);
  }
  return listed;
}
