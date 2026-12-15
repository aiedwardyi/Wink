export interface ProviderUpdate {
  status: "available" | "current" | "busy" | "updated" | "failed";
  installed: string | null;
  latest: string;
}
