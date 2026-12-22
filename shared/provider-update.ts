// Extract the full version from a CLI banner, including any build and revision.
export function providerVersion(text?: string | null) {
  return text?.match(/(?:^|[\s(v])(\d+\.\d+\.\d+-R\d+(?:\.\d+)?)(?=$|[\s)+])/i)?.[1]
    ?? text?.match(/(?:^|[\s(v])(\d+\.\d+\.\d+)(?=$|[\s)+])/i)?.[1] ?? null;
}

/** Why an update failed, when that is known. */
export const UPDATE_FAILURES = ["space", "offline", "stopped", "blocked"] as const;
export type UpdateFailure = (typeof UPDATE_FAILURES)[number];

export interface UpdateProgress {
  /** Set where Wink can tell the download from the install after it. */
  stage?: "download" | "install";
  /** Bytes on disk against the size the AI publishes; missing where it publishes none. */
  percent?: number;
}

export interface ProviderUpdate extends UpdateProgress {
  status: "available" | "updating" | "current" | "updated" | "failed";
  installed: string | null;
  latest: string;
  reason?: UpdateFailure;
}
