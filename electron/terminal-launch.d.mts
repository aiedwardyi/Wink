import type { EventEmitter } from "node:events";
import type { InstallDescriptor } from "./engine-install.mjs";
type Launcher = (file: string, args: string[], options: { windowsHide?: boolean; env?: NodeJS.ProcessEnv }) => EventEmitter;
type CaptureLauncher = (file: string, args: string[], options: undefined, done: (error: Error | null, stdout: string) => void) => EventEmitter;
export declare function openInstallTerminal(install: InstallDescriptor, platform?: string, run?: Launcher,
  deps?: { pathEnv?: string; pathExt?: string; existsSync?: (path: string) => boolean; tempDir?: string; shell?: string | null; onDone?: () => void }): Promise<boolean>;
export declare function openSignInTerminal(signIn: InstallDescriptor, platform?: string, run?: Launcher): Promise<boolean>;
export declare function openBlankTerminal(platform?: string, run?: Launcher): Promise<boolean>;
export declare function createMacInstallLauncher(run?: CaptureLauncher, deps?: { shell?: string | null; tempDir?: string }): (install: InstallDescriptor | null, instanceId: string) => Promise<boolean>;
