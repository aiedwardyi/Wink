export function previewPane(pane: {
  botPane: boolean;
  cwd: string;
  command: string;
  shellExecuting: boolean;
  runningCommand?: object | null;
  turn: number;
  exitCode: number | null;
  pty: { released?(): boolean };
  remote?: boolean;
  retired?: boolean;
  personTyped?: boolean;
  commandUserInput?: boolean;
}, cwd: string, windows: boolean): boolean;

export function previewRequests(href: string): (request: { method: string; resourceType: string; url: string }) => boolean;
