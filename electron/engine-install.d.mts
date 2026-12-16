export interface InstallEvent { sender?: object; senderFrame?: object }
export interface InstallDescriptor { command: string; driverKind?: string; needsNode?: boolean; signInCommand?: string }
export type InstallHandler = (event: InstallEvent, instanceId: string, installOnly?: boolean, client?: string) => Promise<"running" | "opened" | "copied" | "manual" | "installed" | "failed">;
export declare function registerEngineInstall(ipcMain: { handle(channel: string, fn: InstallHandler): void }, options: {
  trusted(event: InstallEvent): boolean;
  server(): { port: number; token?: string };
  copy(text: string): void;
  platform?: string;
  locale?(): string;
  fetch?(url: string, init: RequestInit): Promise<{ ok: boolean; json(): Promise<InstallDescriptor> }>;
  open?(install: InstallDescriptor | null, instanceId: string): Promise<boolean>;
  background?(install: InstallDescriptor): Promise<boolean>;
  blank?(): Promise<boolean>;
}): void;
