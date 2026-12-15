import type { Plugin } from "vite";

function patch(source: string, edits: [string, string, string?][]) {
  source = source.replaceAll("\r\n", "\n");
  for (const [start, replacement, until] of edits) {
    const from = source.indexOf(start);
    const to = until ? source.indexOf(until, from + start.length) : from + start.length;
    if (from < 0 || from !== source.lastIndexOf(start) || to < 0 || (until && to !== source.lastIndexOf(until))) {
      throw new Error("Unexpected Wink worker markup: " + start);
    }
    source = source.slice(0, from) + replacement + source.slice(to);
  }
  return source;
}

const row = `export function WorkerRow({ run, state, livePanes = null, onOpenTerminalPane }: ShownRun & Pick<WorkerSource, "livePanes" | "onOpenTerminalPane">) {
  const { t } = useI18n();
  const sessionId = state === "ended" ? null : listedSessionId(run, livePanes);
  const open = sessionId && onOpenTerminalPane ? () => onOpenTerminalPane(sessionId) : undefined;
  const Row = open ? "button" : "div";
  return (
    <div data-worker-run={run.id} className="flex w-full flex-col">
      <Row
        type={open ? "button" : undefined}
        onClick={open}
        aria-description={open ? t("terminal.open") : undefined}
        className={cn("flex w-full border-b border-hairline/40 py-0.5 text-left text-[13px]", open && "group active:scale-100")}
      >
        <span className={cn("flex w-full min-w-0 items-center gap-2.5 rounded-xl px-3 py-1.5", open && "group-hover:bg-raised/50")}>
          <WorkerLine run={run} state={state} />
        </span>
      </Row>
    </div>
  );
}`;

export const launchRows = {
  name: "wink-t3-launch-rows",
  enforce: "pre",
  transform: (source: string, id: string) => {
    if (id.endsWith("/src/components/WorkerRows.tsx")) return patch(source, [
      ["memo, useCallback, useEffect", "memo, useEffect"],
      ["Check, ChevronDown, ScrollText", "Check, ScrollText"],
      ['import { Fold } from "./Fold";\n', ""],
      ["  const workerAt = useMemo(", "  return useMemo(() => workerAnchors(workers, messages), [messages, workers]);\n}", "\n\nexport function WorkerMark("],
      ["NoteReport({ note, settled = false }: { note: PaneNote; settled?: boolean })", "NoteReport({ note }: { note: PaneNote })"],
      ["noteText(note, t, settled)", "noteText(note, t)"],
      ["/** A worker run's one transcript row;", row, "\n\nconst FOCUSABLE ="],
    ]);
    if (id.endsWith("/src/components/ChatView.tsx")) return patch(source, [
      ["/** Bot-spawned pane ids still open,", "/** A cached roster can paint status while the current bot's read is pending. Only confirmed panes can open. */", "\nexport function useLivePanes("],
      ["runs: readonly WorkerRun[] = []): Set<string> | null {", "runs: readonly WorkerRun[] = []) {"],
      ["botId: string; ids: Set<string> } | null", "botId: string; ids: Set<string> | null } | null"],
      ["const livePanes = live?.botId === botId ? live.ids : lastLive.get(botId) ?? null;",
        `const confirmed = enabled && live?.botId === botId ? live.ids : null;
  const livePanes = confirmed ?? lastLive.get(botId) ?? null;`],
      ["const opened = new Set<string>();", `const opened = new Set<string>();
    const save = (ids: Set<string>, snapshot = false) => {
      lastLive.set(botId, ids);
      // A single pane event cannot confirm the rest of a cached roster.
      setLive((prev) => ({ botId, ids: snapshot || (prev?.botId === botId && prev.ids) ? ids : null }));
    };`, "\n    const read = () => void Promise.resolve()"],
      ["if (!alive || !snapshot?.panes) return;", `if (!alive) return;
      if (!snapshot?.panes || (snapshot.botId && snapshot.botId !== botId)) return setLive(null);`],
      ["save(ids);\n    }).catch(() => {});", "save(ids, true);\n    }).catch(() => { if (alive) setLive(null); });"],
      ["const retry = () => {\n          timer", "const retry = () => {\n          setLive(null);\n          timer"],
      ["if (!Array.isArray(body?.panes))", "if (!Array.isArray(body?.panes) || (body.botId && body.botId !== botId))"],
      ["return livePanes;", "return { livePanes, confirmed };"],
      ["const { workerAt, open, toggle } = useWorkerRows", "const workerAt = useWorkerRows"],
      ["const live = livePanes && worker.run.sessionId", `const own = !worker.run.botId || worker.run.botId === bot.id;
              return <WorkerRow {...worker} livePanes={own ? livePanes : null} onOpenTerminalPane={onOpenTerminalPane} />;`, "\n            }\n            default:"],
      ["onOpenTerminal, onOpenTerminalPane }: { bot: Bot;", "onOpenTerminal, onOpenTerminalPane, onOpenWorkerLaunch = onOpenTerminalPane }: { bot: Bot;"],
      ["onOpenTerminalPane?: (sessionId: string) => void }) {", "onOpenTerminalPane?: (sessionId: string) => void; onOpenWorkerLaunch?: (sessionId: string) => void }) {"],
      // The isolated host has no terminal endpoint.
      ["const livePanes = useLivePanes(bot.id, !preview &&", "const { livePanes, confirmed } = useLivePanes(bot.id, !!onOpenWorkerLaunch && !preview && !hidden &&"],
      [`onOpenTerminalPane={onOpenTerminalPane}
            workers={rowWorkers}
            livePanes={livePanes}`, `onOpenTerminalPane={preview || hidden ? undefined : onOpenWorkerLaunch}
            workers={rowWorkers}
            livePanes={confirmed}`],
    ]);
  },
} satisfies Plugin;
