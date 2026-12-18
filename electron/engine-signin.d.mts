import type { InstallDescriptor, InstallHandler } from "./engine-install.mjs";

export declare function openEngineSignIn(instanceId: string, options: {
  resolve(instanceId: string): Promise<InstallDescriptor>;
  copy(text: string): void;
  open?(signIn: InstallDescriptor): Promise<boolean>;
  blank?(): Promise<boolean>;
}): ReturnType<InstallHandler>;
