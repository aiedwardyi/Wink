export type HelperRecord = {
  title: string;
  driver: string;
  model: string | null;
  state: "starting" | "working" | "waiting" | "done" | "failed" | "ended";
  prompt: string | null;
  progress: string | null;
  result: string | null;
};
