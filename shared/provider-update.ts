// Extract the full version from a CLI banner, including any build and revision.
export function providerVersion(text?: string | null) {
  return text?.match(/(?:^|[\s(v])(\d+\.\d+\.\d+-R\d+(?:\.\d+)?)(?=$|[\s)+])/i)?.[1]
    ?? text?.match(/(?:^|[\s(v])(\d+\.\d+\.\d+)(?=$|[\s)+])/i)?.[1] ?? null;
}

export interface ProviderUpdate {
  status: "available" | "current" | "busy" | "updated" | "failed";
  installed: string | null;
  latest: string;
}
