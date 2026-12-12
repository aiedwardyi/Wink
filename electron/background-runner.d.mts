export interface JobKey { id: string; botId: string; threadId: string }
export interface JobMeta extends JobKey { cwd: string; label: string; instruction: string; digest: string }
export interface JobRecord extends JobMeta { exit: number | null; stopped: boolean; tail?: string; truncated?: boolean }
export interface JobLaunch extends JobMeta { command: string; engine: string }
export function createJobRunner(options: { changed: (job: JobRecord) => void; count?: () => number; free?: () => number }): {
  start(input: JobLaunch): Promise<JobRecord | null>;
  read(scope: JobKey): JobRecord;
  stop(scope: JobKey): Promise<JobRecord>;
  pending(): JobRecord[];
  live(): number;
  ack(scope: JobKey): boolean;
};
