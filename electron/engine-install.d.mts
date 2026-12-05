export interface InstallEvent { sender?: object; senderFrame?: object }
export interface InstallDescriptor { command: string; driverKind?: string; needsNode?: boolean; signInCommand?: string }
/** "running": a window installs (Windows). A Mac installs inside Wink and answers when it ends: "installed", "sign-in" (installed; the page starts Wink's sign-in) or "failed". */
export type InstallResult = "running" | "opened" | "copied" | "installed" | "sign-in" | "failed";
export type InstallHandler = (event: InstallEvent, instanceId: string, installOnly?: boolean) => Promise<InstallResult>;
export declare function registerEngineInstall(ipcMain: { handle(channel: string, fn: InstallHandler): void }, options: {
  trusted(event: InstallEvent): boolean;
  server(): { port: number; token?: string };
  copy(text: string): void;
  fetch?(url: string, init: RequestInit): Promise<{ ok: boolean; json(): Promise<InstallDescriptor> }>;
  open?(install: InstallDescriptor): Promise<boolean>;
  blank?(): Promise<boolean>;
  /** A Mac's install: true once it finished, false when it failed, null when it could not start. */
  background?(install: InstallDescriptor): Promise<boolean | null>;
  platform?: string;
}): void;
