type Entry = { enabled?: boolean; ssh?: string; root?: unknown; account?: unknown; device?: unknown };
type Host = { name: string; ssh: string; device?: string };
export function fullEntry(entry: Entry): boolean;
export function remoteHost(name: string, hosts: Record<string, Entry>): Host;
export function remoteSshArgs(host: Host & { owner: string }, body: string[]): string[];
export function hostRefusal(target: string, text: string): string | undefined;
