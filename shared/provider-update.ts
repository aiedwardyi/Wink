// Extract the full version from a CLI banner, including any build and revision.
export function providerVersion(text?: string | null) {
  return text?.match(/(?:^|[\s(v])(\d+\.\d+\.\d+-R\d+(?:\.\d+)?)(?=$|[\s)+])/i)?.[1]
    ?? text?.match(/(?:^|[\s(v])(\d+\.\d+\.\d+)(?=$|[\s)+]|\.windows)/i)?.[1] ?? null;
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

/** The AIs that work better with Git: Windows gets it with them. */
export const WITH_GIT = new Set(["claudeAgent", "codex"]);

/** An AI's first install, from the press until it answers. */
export interface FirstInstall extends UpdateProgress {
  /** "window": the hidden run could not start, so only a terminal window can install it. */
  status: "installing" | "installed" | "failed" | "window";
  /** Where the maker publishes the size: the version that downloads, and how much of it is here, in MB. */
  download?: { version: string; done: number; total: number };
  /** The last lines the installer printed. They stay on this PC. */
  lines: string[];
  reason?: UpdateFailure;
  /** The account whose sign-in starts once this is installed. */
  signIn?: string;
}

export interface ProviderUpdate extends UpdateProgress {
  status: "available" | "updating" | "current" | "updated" | "failed";
  installed: string | null;
  latest: string;
  reason?: UpdateFailure;
}
