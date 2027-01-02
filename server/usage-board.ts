import { randomUUID } from "node:crypto";
import { emailNames } from "../shared/account-email-names.ts";
import { classifyChatError, paymentLink } from "../shared/chat-error.ts";
import { usageIdentity, usageLogin, usageLoginChanged } from "../shared/usage-identity.ts";

import type { UsageBoard, UsageBoardAccount, UsageBoardEngineId, UsageBoardEvent, UsageBoardFrame, UsageBoardRun, UsageBoardWindow } from "../src/lib/usage-board.ts";
import { isInstanceId, type AccountDrain } from "./accounts.ts";
import { CODEX_CREDIT_NAME } from "./codex-credit.ts";
import { observedRateLimits, reportOwner, type RateLimitsReport } from "./rate-limits-store.ts";
import type { createUsageHistory } from "./usage-history.ts";

type AccountRow = {
  id: string; of: string; driverKind: string; generation: number; existing: boolean; state: "pending" | "ready" | "stopped";
  blocked?: boolean; checking?: boolean; identity?: string; credit?: true; userSignedOut?: true;
  status?: { state: "available" | "unavailable" | "checking"; cliMissing?: boolean; authenticated?: boolean; account?: string; accountIdentity?: string; planType?: string };
};
type Bot = { id: string; name: string; base: string };
type WorkerRun = {
  botId: string; paneId: string; label: string; engine: string;
  accountId: string; accountGeneration: number; state: UsageBoardRun["state"];
};
type Runs = { known: true; runs: WorkerRun[] } | { known: false; reason: "no-host" | "old-host" | "error" | "timeout" };
type MainChange = {
  base: string; engine: "claude" | "codex" | "grok" | "gemini"; from: { id: string; generation: number }; to: { id: string; generation: number }; seq: number;
};
type Turn = { turnId: string; botId: string; threadId?: string; accountId: string; generation: number };
type History = Pick<ReturnType<typeof createUsageHistory>, "record" | "event" | "purge" | "since" | "snapshot">;
type Deps = {
  accounts: { list(): readonly AccountRow[]; defaultFor(base: string): string | undefined; readonly drains: Readonly<Record<string, AccountDrain>> };
  names: {
    get(id: string): { id: string; engine: UsageBoardEngineId; number: number; nickname: string | null; name: string } | null;
    setDisplayNames?(names: ReadonlyMap<string, string>): void;
  };
  rateLimits: { get(id: string): RateLimitsReport | undefined; delete(id: string): boolean };
  accountChanged?: (id: string, ready: boolean) => void;
  codexPromo?(id: string, generation: number): boolean;
  history: History;
  runs(timeoutMs: number): Promise<Runs>;
  bots(): readonly Bot[];
  now?: () => number;
};
type Cursor = { boot: string; revision: number; counter: number; accounts: string; epoch: number };
const engines = new Map<string, UsageBoardEngineId>([["claudeAgent", "claude"], ["codex", "codex"], ["grokAgent", "grok"], ["antigravityAgent", "gemini"], ["gemini", "gemini"], ["muse", "muse"]]);
const titles = { claude: "Claude", codex: "Codex", grok: "Grok", gemini: "Gemini", muse: "Muse" } satisfies Record<UsageBoardEngineId, string>;
const FIXED_WINDOW_ID = /^spark:(?:five_hour|seven_day)$|^(?:(?:gemini|3p):)?(?:five_hour|seven_day(?:_[a-z_]+)?|primary|secondary|daily|session|week)$/;

function kind(window: { id: string; windowMinutes?: number }): UsageBoardWindow["kind"] {
  if (window.windowMinutes === 300 || window.id === "five_hour") return "session";
  if (window.windowMinutes === 10080 || window.id === "seven_day" || window.id.startsWith("seven_day_")) return "week";
  if (window.windowMinutes === undefined) {
    if (window.id === "primary") return "session";
    if (window.id === "secondary") return "week";
  }
  return "other";
}

export function createUsageBoard(deps: Deps) {
  const now = deps.now ?? Date.now;
  const boot = randomUUID();
  const cursors = new Map<string, Cursor>();
  // Keep a replaced login's turn id until settlement so a late refusal cannot block its successor.
  const turns = new Map<string, Turn | null>();
  const reports = new Map<string, { generation: number; at: number; windows: RateLimitsReport["windows"] }>();
  const seenReports = new Set<string>();
  const mainSequences = new Map<string, number>();
  const listeners = new Set<(frame: UsageBoardFrame) => void>();
  const queue: Array<{ id: string; generation: number; report: RateLimitsReport }> = [];
  let queued = false;
  let frameTimer: ReturnType<typeof setTimeout> | undefined;
  let revision = Math.max(0, now());
  let accountSet = "";
  let bootChecks = "";
  let epoch = 0;
  let previous = new Map<string, number>();
  let shownFolds = "[]";
  // Accounts the last known runs had workers on: a read without runs keeps that answer instead of flipping rows.
  const working = new Set<string>();
  const identities = new Map<string, string | null>();
  // Account id to how many times its sign-in changed this boot: the board's stand-in for an identity it never carries.
  const logins = new Map<string, number>();
  // Account id to the generation and time the CLI refused it for a past-due payment. It belongs to the signed-in
  // identity: a sign-out or identity change drops it, and only a good send or a usage reading observed after it clears it.
  const unpaid = new Map<string, { generation: number; at: number; link?: string; trialEnded?: true }>();
  // The same for a usage read Google refused until the account is verified, with Google's link and the sign-in it refused.
  const unverified = new Map<string, { generation: number; login: string; at: number; link: string }>();
  // The sign-in a Gemini verify link belongs to: the account's generation and the identity its status names. A status that
  // names no one (signed in without an address, signed out, not checked yet) has none, so no link is stored or kept for it.
  const signInOf = (row: { generation: number; status?: Parameters<typeof usageIdentity>[0] }) => {
    const identity = usageIdentity(row.status ?? {});
    return identity ? `${row.generation}:${identity}` : undefined;
  };

  for (const row of deps.accounts.list()) {
    const report = observedRateLimits(deps.rateLimits.get(row.id));
    const at = report ? Date.parse(report.observedAt) : NaN;
    if (report && Number.isSafeInteger(at) && at >= 0) reports.set(row.id, { generation: row.generation, at, windows: report.windows.map((window) => ({ ...window })) });
  }

  function publish() {
    if (!listeners.size || frameTimer) return;
    frameTimer = setTimeout(() => {
      frameTimer = undefined;
      const frame: UsageBoardFrame = { kind: "usage.board", revision };
      for (const callback of listeners) {
        try { callback(frame); } catch {}
      }
    }, 2_000).unref();
  }

  function bump() { revision = Math.max(revision + 1, now()); publish(); }

  function accounts() {
    const rows = deps.accounts.list().filter((row) => engines.has(row.driverKind) && isInstanceId(row.id) && isInstanceId(row.of))
      .map((row) => ({ ...row, codexPromo: row.driverKind === "codex" && Boolean(deps.codexPromo?.(row.id, row.generation)) }));
    for (const row of rows) {
      // A verify link lives only while the status names the sign-in it was stored for; the next read finds it again.
      if (unverified.has(row.id) && unverified.get(row.id)!.login !== signInOf(row)) {
        unverified.delete(row.id);
        bump();
      }
      const before = identities.get(row.id);
      const identity = usageLogin(row.status ?? {}, before);
      if (identity === undefined) continue;
      // Stored before accountChanged runs: its callbacks read the board again.
      identities.set(row.id, identity);
      const named = usageIdentity(row.status ?? {});
      const owner = deps.rateLimits.get(row.id)?.owner;
      // After a restart nothing saw the old sign-in, but its saved report still names it.
      if (usageLoginChanged(before, identity) || (named && owner && owner !== reportOwner(named))) {
        logins.set(row.id, (logins.get(row.id) ?? 0) + 1);
        deps.rateLimits.delete(row.id);
        unpaid.delete(row.id);
        for (const [id, turn] of turns) if (turn?.accountId === row.id) turns.set(id, null);
        deps.history.purge(row.id);
        reports.delete(row.id);
        for (let i = queue.length - 1; i >= 0; i--) if (queue[i].id === row.id) queue.splice(i, 1);
        seenReports.clear();
        deps.accountChanged?.(row.id, row.status?.authenticated !== false);
      }
      if (identity === null) unpaid.delete(row.id);
    }
    const signature = JSON.stringify(rows.map((row) => [row.id, row.of, row.generation, identities.get(row.id), row.codexPromo]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
    if (signature !== accountSet) {
      const current = new Map(rows.map((row) => [row.id, row.generation]));
      const saved = deps.history.snapshot().accounts;
      for (const [id, generation] of new Map([...previous, ...Object.entries(saved).map(([id, value]) => [id, value.generation] as const)])) {
        if (current.get(id) !== generation) deps.history.purge(id);
      }
      for (const [id, report] of reports) if (current.get(id) !== report.generation) reports.delete(id);
      for (const [id, held] of unverified) if (current.get(id) !== held.generation) unverified.delete(id);
      for (const [id, turn] of turns) if (turn && current.get(turn.accountId) !== turn.generation) turns.set(id, null);
      for (const id of working) if (!current.has(id)) working.delete(id);
      previous = current;
      accountSet = signature;
      epoch++;
      bump();
    }
    // A check landing (Not Installed, a sign-in confirmed) changes no account, but open pages must read it.
    const states = JSON.stringify(rows.map((row) => [row.id, row.state, row.existing, row.blocked, row.checking, row.status?.cliMissing, row.status?.authenticated]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
    if (states !== bootChecks) {
      bootChecks = states;
      bump();
    }
    return rows;
  }

  function touch() { accounts(); bump(); return revision; }

  function drain() {
    queued = false;
    const current = new Map(accounts().map((row) => [row.id, row.generation]));
    for (const item of queue.splice(0)) {
      if (current.get(item.id) !== item.generation) continue;
      const windows = item.report.windows;
      deps.history.record(item.id, item.generation, Date.parse(item.report.observedAt),
        windows.find((window) => kind(window) === "session")?.usedPercent ?? null,
        windows.find((window) => kind(window) === "week")?.usedPercent ?? null);
    }
    bump();
  }

  function recordReport(accountId: string, report: RateLimitsReport, turnId?: string) {
    if (!observedRateLimits(report)) return;
    const row = accounts().find((row) => row.id === accountId);
    if (turnId && turns.get(turnId)?.accountId !== accountId) return false;
    const named = usageIdentity(row?.status ?? {});
    if (named) report.owner = reportOwner(named);
    const at = Date.parse(report.observedAt);
    if (!row || !Number.isSafeInteger(at) || at < 0) return;
    const last = reports.get(accountId);
    const windows = report.windows.filter((window) => Number.isFinite(window.usedPercent) && window.usedPercent >= 0
      && Number.isFinite(window.resetsAt ?? 0)).map((window) => ({ id: window.id, usedPercent: window.usedPercent,
      resetsAt: window.resetsAt, windowMinutes: window.windowMinutes }));
    const key = JSON.stringify([accountId, row.generation, at, windows]);
    if (seenReports.has(key)) return;
    seenReports.add(key);
    if (seenReports.size > 1024) seenReports.delete(seenReports.values().next().value!);
    if (at > (unpaid.get(accountId)?.at ?? Infinity)) unpaid.delete(accountId);
    if (at > (unverified.get(accountId)?.at ?? Infinity)) unverified.delete(accountId);
    if (!last || at > last.at) {
      for (const window of windows) {
        const before = last?.windows.find((value) => value.id === window.id);
        if (window.usedPercent >= 100 && (!before || before.usedPercent < 100)) {
          deps.history.event(row.of, { kind: "limit", at, accountId, window: window.id });
        } else if (before && window.usedPercent < before.usedPercent
          && ((before.resetsAt != null && before.resetsAt <= at && window.resetsAt != null && window.resetsAt > before.resetsAt)
            || (before.usedPercent >= 95 && window.usedPercent < 10))) {
          deps.history.event(row.of, { kind: "reset", at, accountId, window: window.id });
        }
      }
      reports.set(accountId, { generation: row.generation, at, windows });
    }
    // History mutations only schedule asynchronous disk writes, including at the queue cap.
    if (queue.length === 256) drain();
    queue.push({ id: accountId, generation: row.generation, report: { observedAt: report.observedAt, windows } });
    if (!queued) { queued = true; setImmediate(() => { if (queued) drain(); }); }
    bump();
  }

  function recordMain(change: MainChange) {
    if (change.seq <= (mainSequences.get(change.base) ?? -1)) return;
    accounts();
    mainSequences.set(change.base, change.seq);
    deps.history.event(change.base, { kind: "main", at: now(), from: change.from.id, to: change.to.id });
    touch();
  }

  function turnStarted(turn: Turn) {
    const row = accounts().find((row) => row.id === turn.accountId && row.generation === turn.generation);
    if (turns.has(turn.turnId)) return;
    turns.set(turn.turnId, row ? { ...turn } : null);
    if (row) bump();
  }

  function turnSettled(turnId: string, ok = false) {
    const turn = turns.get(turnId);
    if (!turns.delete(turnId)) return;
    if (ok && turn) {
      unpaid.delete(turn.accountId);
      unverified.delete(turn.accountId);
    }
    bump();
  }

  function paid(accountId: string) {
    if (unpaid.delete(accountId)) bump();
  }

  function paymentDue(accountId: string, turnId?: string, message?: string) {
    const row = accounts().find((row) => row.id === accountId);
    if (!row || (turnId && turns.get(turnId)?.accountId !== accountId)) return;
    const notice = message && classifyChatError(message.trim());
    const trial = notice && notice.kind === "known" && notice.key === "chatNotice.trialEnded";
    unpaid.set(accountId, { generation: row.generation, at: now(), link: trial ? notice.link : message && paymentLink(message),
      ...(trial && { trialEnded: true }) });
    bump();
  }

  // The account's sign-in now. Reading it notices a changed identity first, so a read started after reads the new one.
  function login(accountId: string) {
    const row = accounts().find((row) => row.id === accountId);
    return row && signInOf(row);
  }

  // `from`: login() when the refused read started. The link is only that sign-in's, so a later one never shows it, and a
  // sign-in its status does not name gets none.
  function verify(accountId: string, link: string, from: string | undefined) {
    const row = accounts().find((row) => row.id === accountId);
    if (!row || from === undefined || from !== signInOf(row)) return;
    unverified.set(accountId, { generation: row.generation, login: from, at: now(), link });
    bump();
  }

  // Google no longer holds the account: chat moved to an API key, or agy answered for `from` with no plan
  // (an API key, a Cloud login, signed out). Without `from` it is the user's own switch and always applies.
  function release(accountId: string, from?: string) {
    if (from !== undefined && from !== login(accountId)) return;
    if (unverified.delete(accountId)) bump();
  }

  function freeze(cursor?: string) {
    const rows = accounts();
    const secrets = rows.flatMap((row) => [row.identity, row.status?.account, row.status?.accountIdentity])
      .filter((value): value is string => !!value).flatMap((value) => [value, ...(value.match(/[\w.+-]+@[\w.-]+/g) ?? []).flatMap((email) => email.split("@"))])
      .map((value) => value.toLowerCase());
    const text = (value: string, fallback: string) => /\S+@\S+/.test(value) || secrets.some((secret) => value.toLowerCase().includes(secret)) ? fallback : value;
    const bots = deps.bots().map((bot) => ({ id: bot.id, base: bot.base, name: text(bot.name, "Bot") }));
    const active = [...turns.values()].filter(turn => turn !== null);
    const old = cursor && cursors.get(cursor);
    const full = !old || old.boot !== boot || old.accounts !== accountSet || old.epoch !== epoch || old.revision > revision;
    const history = deps.history.since(full ? undefined : old.counter);
    const board: UsageBoard = { version: 1, revision, cursor: "", full, at: now(), runs: "unknown", engines: [] };
    const byId = new Map(rows.map((row) => [row.id, row]));
    // A base signed in as an account added beside it: that account's row stands for both (uuid when both report one, else email).
    const login = (row: AccountRow) => row.state === "ready" && !row.blocked && !row.credit && row.status?.authenticated === true
      ? { identity: row.status.accountIdentity, email: row.status.account?.trim().toLowerCase() } : undefined;
    const sameLogin = (a: AccountRow, b: AccountRow) => {
      const [x, y] = [login(a), login(b)];
      return Boolean(x && y && (x.identity && y.identity ? x.identity === y.identity : x.email && x.email === y.email));
    };
    // A base the user signed out, not signed in again, folds the same way while another account of its engine is listed.
    const duplicates = new Set(rows.filter((row) => row.id === row.of && rows.some((other) => other.of === row.of && other.id !== row.id
      && !Object.hasOwn(deps.accounts.drains, other.id) && (sameLogin(row, other) || (row.userSignedOut && !login(row) && !other.credit)))).map((row) => row.id));
    for (const row of rows) {
      const engine = engines.get(row.driverKind)!;
      let group = board.engines.find((group) => group.base === row.of);
      if (!group) {
        group = { engine, base: row.of, mainId: deps.accounts.defaultFor(row.of) ?? row.of, accounts: [], events: [] };
        group.events = (history.events[row.of] ?? []).map((event) => {
          const next: UsageBoardEvent = { seq: event.seq, at: event.at, kind: event.kind };
          if (event.accountId !== undefined) next.accountId = text(event.accountId, "");
          if (event.window !== undefined) next.window = FIXED_WINDOW_ID.test(event.window) ? event.window : text(event.window, "other");
          if (event.from !== undefined) next.from = text(event.from, "");
          if (event.to !== undefined) next.to = text(event.to, "");
          if (event.paneId !== undefined) next.paneId = text(event.paneId, "pane");
          if (event.label !== undefined) next.label = text(event.label, "");
          return next;
        });
        board.engines.push(group);
      }
      const named = deps.names.get(row.id);
      const number = row.credit ? Math.max(0, ...group.accounts.map((account) => account.number)) + 1 : named?.number ?? 1;
      const fallback = row.credit ? CODEX_CREDIT_NAME : engine === "claude" || engine === "codex" || engine === "grok" ? `${titles[engine]} ${number}` : titles[engine];
      // Validated user labels may match the provider's sign-in name.
      const nickname = named?.nickname && named.name === named.nickname && !named.nickname.includes("@") ? named.nickname : null;
      const report = observedRateLimits(deps.rateLimits.get(row.id));
      const shownWindows = (windows: RateLimitsReport["windows"]): UsageBoardWindow[] => windows.filter((window) => Number.isFinite(window.usedPercent)).map((window) => ({
        id: FIXED_WINDOW_ID.test(window.id) ? window.id : text(window.id, "other"), kind: kind(window), usedPercent: window.usedPercent,
        resetsAt: Number.isFinite(window.resetsAt) ? window.resetsAt : null,
        windowMinutes: Number.isFinite(window.windowMinutes) ? window.windowMinutes! : null,
        ...(window.otherPoolLeft && { otherPoolLeft: true }),
      }));
      const points = history.accounts[row.id];
      const busy = new Set(active.filter((turn) => turn.accountId === row.id).map((turn) => turn.botId));
      const accountBots: UsageBoardAccount["bots"] = [...busy].map((botId) => {
        const threads = active.filter((turn) => turn.accountId === row.id && turn.botId === botId).flatMap((turn) => turn.threadId ? [text(turn.threadId, "")] : []);
        return { botId: text(botId, "bot"), bot: bots.find((bot) => bot.id === botId)?.name ?? "Bot", busy: true, ...(threads.length && { threads }) };
      });
      if (row.id === group.mainId) for (const bot of bots) {
        if (bot.base === row.of && !active.some((turn) => turn.botId === bot.id)) accountBots.push({ botId: text(bot.id, "bot"), bot: bot.name, busy: false });
      }
      let signIn: UsageBoardAccount["signIn"] = "unknown";
      if (Object.hasOwn(deps.accounts.drains, row.id)) signIn = "draining";
      else if (row.status?.cliMissing || byId.get(row.of)?.status?.cliMissing) signIn = "cli-missing";
      else if (row.checking) signIn = "unknown";
      // A ready account is blocked while its sign-in is unconfirmed, not only after a sign-out.
      else if (row.blocked && !row.existing && row.state === "ready") signIn = "unknown";
      else if (row.blocked || row.state === "stopped") signIn = "signed-out";
      else if (row.state === "pending") signIn = "signing-in";
      else if (!row.existing) signIn = "ready";
      else if (row.status?.authenticated === true) signIn = "ready";
      else if (row.status?.authenticated === false) signIn = "signed-out";
      const due = unpaid.get(row.id);
      if (signIn === "ready" && due?.generation === row.generation) signIn = "payment-due";
      const held = unverified.get(row.id);
      const verifyUrl = signIn === "ready" && held && held.login === signInOf(row) ? held.link : undefined;
      if (verifyUrl) signIn = "verify";
      if (engine === "codex" && signIn === "ready" && (report?.planType ?? row.status?.planType) === "free") signIn = "free";
      const observedAt = report ? Date.parse(report.observedAt) : NaN;
      const account: UsageBoardAccount = { id: row.id, number, nickname, name: nickname ?? text(named?.name ?? fallback, fallback), main: row.id === group.mainId,
        signIn, coverage: "unknown", windows: shownWindows(report?.windows ?? []),
        ...(report?.poolWindows && { poolWindows: shownWindows(report.poolWindows) }), observedAt: Number.isFinite(observedAt) ? observedAt : null,
        history: points?.generation === row.generation ? { fine: points.fine, coarse: points.coarse } : { fine: [], coarse: [] },
        bots: accountBots, workers: null, ...(logins.has(row.id) ? { login: logins.get(row.id)! } : {}), ...(row.credit ? { credit: true as const } : {}), ...(row.codexPromo ? { codexPromo: true as const } : {}) };
      if (signIn === "payment-due" && due?.link) account.paymentUrl = due.link;
      if (signIn === "payment-due" && due?.trialEnded) account.trialEnded = true;
      if (verifyUrl) account.verifyUrl = verifyUrl;
      group.accounts.push(account);
    }
    return { board, rows: rows.map((row) => ({ id: row.id, generation: row.generation })), instances: rows.map((row) => ({ instanceId: row.id, snapshot: row.status ?? {} })), bots, text, counter: history.counter, accounts: accountSet, epoch, duplicates };
  }

  function syncDisplayNames(boardEngines: readonly UsageBoard["engines"][number][], instances: readonly { instanceId: string; snapshot: { authenticated?: boolean; account?: string } }[]) {
    if (!deps.names.setDisplayNames) return;
    const displayed = new Map<string, string>();
    for (const group of boardEngines) {
      for (const [id, label] of emailNames(group, instances)) displayed.set(id, label);
    }
    deps.names.setDisplayNames(displayed);
  }

  async function read(cursor?: string): Promise<UsageBoard> {
    let snapshot = freeze(cursor);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const runs = await Promise.race([
      Promise.resolve().then(() => deps.runs(300)).catch((): Runs => ({ known: false, reason: "error" })),
      new Promise<Runs>((resolve) => { timer = setTimeout(() => resolve({ known: false, reason: "timeout" }), 300); }),
    ]).finally(() => { clearTimeout(timer); });
    if (revision > snapshot.board.revision) snapshot = freeze(cursor);
    const { board } = snapshot;
    board.runs = runs.known ? "known" : runs.reason === "old-host" ? "old-host" : "unknown";
    for (const group of board.engines) for (const account of group.accounts) {
      if (!runs.known) continue;
      const generation = snapshot.rows.find((row) => row.id === account.id)!.generation;
      const seen = new Set<string>();
      account.workers = [];
      for (const run of runs.runs) {
        if (run.accountId !== account.id || run.accountGeneration !== generation || run.engine !== group.engine || seen.has(run.paneId)) continue;
        seen.add(run.paneId);
        account.workers.push({ botId: snapshot.text(run.botId, "bot"), bot: snapshot.bots.find((bot) => bot.id === run.botId)?.name ?? "Bot",
          paneId: snapshot.text(run.paneId, "pane"), label: snapshot.text(run.label, ""), state: run.state });
      }
      if (account.workers.length) working.add(account.id);
      else working.delete(account.id);
    }
    // Main and its bots, busy bots and running workers keep the base's own row.
    const folds: string[] = [];
    for (const group of board.engines) {
      const folded = group.accounts.filter((account) => snapshot.duplicates.has(account.id) && !account.main && !account.bots.length && !working.has(account.id));
      if (!folded.length) continue;
      group.accounts = group.accounts.filter((account) => !folded.includes(account));
      group.duplicates = folded.map((account) => account.id);
      folds.push(...group.duplicates);
    }
    // Rows come and go without an account change: the next read is a full one, so a returning row brings its whole history.
    if (JSON.stringify(folds) !== shownFolds) {
      shownFolds = JSON.stringify(folds);
      epoch++;
      bump();
    }
    syncDisplayNames(board.engines, snapshot.instances);
    board.cursor = randomUUID();
    cursors.set(board.cursor, { boot, revision: board.revision, counter: snapshot.counter, accounts: snapshot.accounts, epoch: snapshot.epoch });
    if (cursors.size > 512) cursors.delete(cursors.keys().next().value!);
    return board;
  }

  async function handle(url: URL | string) {
    let parsed: URL;
    try { parsed = new URL(url, "http://localhost"); } catch { return { status: 400, body: { error: "Invalid URL" } }; }
    if (parsed.pathname !== "/api/usage/board") return { status: 404, body: { error: "Not found" } };
    return { status: 200, body: await read(parsed.searchParams.get("cursor") ?? undefined) };
  }

  function onFrame(callback: (frame: UsageBoardFrame) => void) {
    listeners.add(callback);
    return () => { listeners.delete(callback); if (!listeners.size) { clearTimeout(frameTimer); frameTimer = undefined; } };
  }

  const pastDue = (id: string, generation: number) => unpaid.get(id)?.generation === generation;
  const blockedForUsage = (id: string, generation: number) =>
    pastDue(id, generation) || unverified.get(id)?.generation === generation;
  function sync() {
    const rows = accounts();
    if (deps.names.setDisplayNames) {
      const { board, instances } = freeze();
      syncDisplayNames(board.engines, instances);
    }
    return rows;
  }
  return { blockedForUsage, pastDue, read, handle, touch, sync, turnStarted, turnSettled, paymentDue, paid, login, verify, release, recordReport, recordMain, onFrame };
}
