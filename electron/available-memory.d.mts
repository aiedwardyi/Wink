export type MemorySource = { platform: NodeJS.Platform; vmStat?(): string };
export function macAvailable(stats: string): number;
export function memoryReader(free?: () => number, source?: MemorySource): () => number;
