import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { GithubProblem, RoutineRequestSchedule } from "../shared/routine-request.ts";
import type { DeviceListItem } from "./device-sync.ts";
import { ghRun, type MapGh } from "./map-pr.ts";
import { redactSecretsInText } from "./redact.ts";

type Watch = Extract<RoutineRequestSchedule, { type: "github" }>;

/** One bot that starts on one kind of event, since when. */
export interface GithubStart {
  botId: string;
  repo: string;
  event: Watch["event"];
  from: number;
  at?: number;
  id?: string;
}

export interface GithubOptions {
  /** This PC and data folder; undefined when the OS names no machine. */
  device?: string;
  /** Lets the person's other PCs know what starts here. */
  tell?: (starts: GithubStart[], reviewed: Record<string, number>) => void;
  syncId?: (botId: string) => string | undefined;
  firstPoll?: (botId: string) => boolean;
  elsewhere?: (starts: GithubStart[]) => (boolean | "reviewed")[];
  gh?: MapGh;
}

export interface PullEvent {
  event: Watch["event"];
  id: string;
  at: number;
  data: string;
}

/** What one read found; every time in it is GitHub's. */
export interface PullRead {
  at: number;
  events: PullEvent[];
  /** When each closed pull request was closed. */
  closed: Map<string, number>;
  /** When this PC's own account opened a pull request, by event id and, unlike the rest, by this PC's clock. */
  own: Map<string, number>;
}

/** The pull request an event id belongs to: "owner/name/7". */
export const pullOf = (eventId: string) => eventId.split("/", 3).join("/");

/** The commit a checks event belongs to, whichever outcome it tells; any other event id as it is. */
export const commitOf = (eventId: string) => eventId.split("/", 5).join("/");

/** A second watch in the same store cannot spend the same event. The winner can reopen its own claim after a crash. */
export function claimGithubEvents(directory: string, bot: string, watch: string, events: PullEvent[]) {
  const db = new DatabaseSync(join(directory, "github-reviews.db"));
  try {
    db.exec("BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS reviews (bot TEXT, event TEXT, watch TEXT, PRIMARY KEY (bot, event)) WITHOUT ROWID");
    const claim = db.prepare("INSERT OR IGNORE INTO reviews (bot, event, watch) VALUES (?, ?, ?)");
    const owner = db.prepare("SELECT watch FROM reviews WHERE bot = ? AND event = ?");
    const mine = events.filter(({ id: event }) => {
      claim.run(bot, event, watch);
      return owner.get(bot, event)?.watch === watch;
    });
    db.exec("COMMIT");
    return mine;
  } finally {
    db.close();
  }
}

const OLD_CHECKS_PASSES = 10;

const actor = z.object({ login: z.string().min(1) });
const author = z.object({ user: actor.nullish(), author_association: z.string().nullish(), created_at: z.string().nullish() });
const commitId = z.string().regex(/^[a-f0-9]{40}$/);
const pull = author.extend({
  number: z.number().int().positive(), title: z.string(), updated_at: z.string(),
  state: z.string(), closed_at: z.string().nullish(),
  head: z.object({ sha: commitId, ref: z.string().nullish(), repo: z.object({ full_name: z.string() }).nullish() }),
});
const activity = z.object({ type: z.string(), created_at: z.string(), actor: actor.nullish(), payload: z.unknown() });
const push = z.object({ head: commitId, ref: z.string() });
const response = author.extend({
  id: z.number().int(), body: z.string().nullish(), submitted_at: z.string().nullish(),
  pull_request_review_id: z.number().nullish(), state: z.string().nullish(),
});
const check = z.object({
  status: z.string(), completed_at: z.string().nullish(), conclusion: z.string().nullish(),
  app: z.object({ slug: z.string().nullish() }).nullish(),
});
const status = z.object({ state: z.string(), updated_at: z.string(), avatar_url: z.string().nullish() });
const workflow = z.object({ status: z.string().nullish(), actor: actor.nullish(), triggering_actor: actor.nullish() });
const writers = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

// A full page of pull requests is megabytes. gh keeps only what is read here, so the server never parses the rest.
const who = (key: string) => `${key}:(.${key}|if .login? then {login} else null end)`;
const KEEP = {
  user: "{login,avatar_url}",
  repo: "{private}",
  pulls: `map({number,title,updated_at,created_at,state,closed_at,author_association,${who("user")},head:{sha:.head.sha,ref:.head.ref,repo:(.head.repo|if . then {full_name} else null end)}})`,
  events: `map({type,created_at,${who("actor")},payload:{head:.payload.head?,ref:.payload.ref?}})`,
  responses: `map({id,author_association,created_at,submitted_at,state,pull_request_review_id,${who("user")},body:(.body // "" | .[0:4000])})`,
  checks: "{check_runs:(.check_runs|map({status,completed_at,conclusion,app:(.app|if . then {slug} else null end)}))}",
  statuses: "{statuses:(.statuses|map({state,updated_at,avatar_url}))}",
  commit: `{${who("author")},${who("committer")}}`,
  workflows: `{workflow_runs:(.workflow_runs|map({status,${who("actor")},${who("triggering_actor")}}))}`,
};

type Page = { tag?: string; more: boolean; body: unknown };

export const headersOf = (raw: string) => raw.split(/\r?\n\r?\n/, 1)[0]!;

export function githubProblem(error: Error): GithubProblem {
  if ("code" in error && error.code === "ENOENT") return "missing";
  if (/gh auth login|HTTP 401|not logged in|not authenticated/i.test(String(error))) return "signin";
  return "unread";
}

/** How long GitHub asked to be left alone, 0 when it named no time; undefined when it did not ask. */
export function githubSlowdown(error: Error, now: number): number | undefined {
  const headers = "stdout" in error ? headersOf(String(error.stdout)) : "";
  const after = /^retry-after: *(\d+)/im.exec(headers)?.[1];
  if (after) return Number(after) * 1000;
  if (!/HTTP 429|rate limit/i.test(String(error))) return undefined;
  const reset = /^x-ratelimit-remaining: *0\b/im.test(headers) && /^x-ratelimit-reset: *(\d+)/im.exec(headers)?.[1];
  return reset ? Math.max(0, Number(reset) * 1000 - now) : 0;
}

/** The bot's sync id is the same on every PC of the person; its own id is not. */
export const githubStartKey = (botSyncId: string, { repo, event }: Pick<GithubStart, "repo" | "event">) =>
  createHash("sha256").update([botSyncId, repo, event].join("\0")).digest("hex").slice(0, 16);

/** 1.0.359 names only the commit. The third key says this PC names the outcome too, so a rerun still counts as new. */
export const reviewedKeys = (syncId: string, id: string) => (commitOf(id) === id ? [id] : [id, commitOf(id), commitOf(id) + "/"])
  .map(part => createHash("sha256").update(["reviewed", syncId, part].join("\0")).digest("hex").slice(0, 16));

type ReviewDevice = Pick<DeviceListItem, "deviceId" | "current" | "prStarts" | "prOwners"> & Partial<Pick<DeviceListItem, "lastSeen" | "offline" | "unreachable">>;
const reachable = (pc: ReviewDevice) => !pc.offline && !pc.unreachable;

/** The publisher can confirm one watcher for events before its own watch began. */
export function githubWatchOwners(starts: Record<string, number>, devices: ReviewDevice[]) {
  const owners: NonNullable<DeviceListItem["prOwners"]> = {};
  const previous = devices.find(device => device.current)?.prOwners;
  for (const { deviceId, current, prStarts } of devices.filter(reachable)) {
    if (current) continue;
    for (const [key, from] of Object.entries(prStarts ?? {})) {
      if (!from || (starts[key] ?? Infinity) <= from) continue;
      const prior = previous?.[key];
      const best = owners[key];
      if (prior && best?.deviceId === prior.deviceId && best.from === prior.from) continue;
      if (!best || (prior?.deviceId === deviceId && prior.from === from) || from < best.from || (from === best.from && deviceId < best.deviceId)) {
        owners[key] = { deviceId, from };
      }
    }
  }
  return Object.keys(owners).length ? owners : undefined;
}

/** The earliest start wins, so of two PCs that hold the same one exactly one keeps it. */
function startsElsewhere(devices: Pick<DeviceListItem, "deviceId" | "current" | "prStarts">[], own: string, key: string, from: number): boolean {
  return devices.some((device) => {
    const at = device.current ? undefined : device.prStarts?.[key];
    return at !== undefined && (at < from || (at === from && device.deviceId < own));
  });
}

export function startsAcrossPcs(pcs: {
  own: () => string;
  syncId: (botId: string) => string | undefined;
  /** The bot's original publisher stays the same even when device records cannot meet. */
  owner?: (syncId: string) => string | undefined | null;
  devices: () => ReviewDevice[];
  /** False when this PC has no record to put them in yet. */
  publish: (starts: Record<string, number>) => boolean;
}): Required<Pick<GithubOptions, "tell" | "elsewhere" | "syncId" | "firstPoll">> {
  let told = "";
  return {
    syncId: pcs.syncId,
    firstPoll: botId => !!pcs.owner || !pcs.syncId(botId),
    tell(starts, reviewed) {
      const record: Record<string, number> = { ...reviewed };
      for (const start of starts) {
        const syncId = pcs.syncId(start.botId);
        if (!syncId) continue;
        const key = githubStartKey(syncId, start);
        record[key] = Math.min(record[key] ?? Infinity, start.from);
      }
      const mine = JSON.stringify(record);
      if (mine !== told && (pcs.publish(record) || !starts.length)) told = mine;
    },
    elsewhere(starts) {
      const devices = starts.length ? pcs.devices() : [];
      const online = devices.filter(reachable);
      return starts.map((start) => {
        const syncId = pcs.syncId(start.botId);
        if (!syncId) return false;
        const owner = pcs.owner?.(syncId);
        const key = githubStartKey(syncId, start);
        if (start.id) {
          const [exact, commit, exactly] = reviewedKeys(syncId, start.id);
          if (devices.some(({ current, prStarts = {} }) => !current && (exact! in prStarts || (commit !== undefined && commit in prStarts && !(exactly! in prStarts))))) return "reviewed";
        }
        if (owner) {
          if (owner === pcs.own()) return false;
          const covers = (from: number) => from <= start.from || (start.at !== undefined && from < start.at);
          const publisher = online.find(device => device.deviceId === owner);
          const from = publisher?.prStarts?.[key];
          if (from !== undefined && covers(from)) return true;
          const picked = publisher?.prOwners?.[key];
          if (picked?.deviceId === pcs.own() && picked.from === start.from) return false;
          if (picked && covers(picked.from) && online.some(pc => pc.deviceId === picked.deviceId && pc.prStarts?.[key] === picked.from)) return true;
        }
        return startsElsewhere(owner === undefined ? devices : online, pcs.own(), key, start.from);
      });
    },
  };
}

export class GithubReader {
  private pages = new Map<string, Map<string, Page>>();
  private last = new Map<string, Page>();
  private now = new Map<string, Page>();
  /** Per repository, the commits whose checks start nothing any more and the passes until they are asked again. */
  private oldChecks = new Map<string, Map<string, number>>();
  /** What GitHub's clock is ahead of this PC's, from its last answer. */
  private skew?: number;
  private readonly gh: MapGh;
  private readonly pcNow: () => number;

  constructor(gh: MapGh = ghRun, pcNow: () => number = Date.now) {
    this.gh = gh;
    this.pcNow = pcNow;
  }

  async clockSkew(): Promise<number> {
    if (this.skew === undefined) await this.page("user", KEEP.user);
    return this.skew!;
  }

  private async page(path: string, keep: string): Promise<Page> {
    const cached = this.now.get(path) ?? this.last.get(path);
    const args = ["api", "--hostname", "github.com", "--include", "--jq", keep];
    if (cached?.tag) args.push("-H", "If-None-Match: " + cached.tag);
    let raw: string | undefined;
    let answer = "";
    try {
      answer = raw = await this.gh(process.cwd(), [...args, path]);
    } catch (error) {
      // gh reports 304 as a nonzero exit on some versions.
      if (!cached || !/HTTP 304\b/.test(String(error))) throw error;
      if (error instanceof Error && "stdout" in error) answer = String(error.stdout);
    }
    const date = Date.parse(/^date: *(.+)$/im.exec(headersOf(answer))?.[1] ?? "");
    this.skew = date ? date - this.pcNow() : this.skew ?? 0;
    let page = cached;
    if (raw !== undefined && !(cached && /^HTTP\/\S+ 304\b/.test(raw))) {
      const headers = headersOf(raw);
      if (!/^HTTP\/\S+ 200\b/.test(headers)) throw new Error("Unexpected GitHub response");
      page = {
        tag: /^etag: *(.+)$/im.exec(headers)?.[1].trim(),
        more: /^link: .*rel="next"/im.test(headers),
        body: JSON.parse(raw.slice(headers.length)),
      };
    }
    this.now.set(path, page!);
    return page!;
  }

  private async list<T>(path: string, schema: z.ZodType<T>, keep: string, key?: string, until?: (row: T) => boolean): Promise<T[]> {
    const rows: T[] = [];
    const url = path + (path.includes("?") ? "&" : "?") + "per_page=100";
    for (let n = 1; ; n++) {
      const { body, more } = await this.page(n === 1 ? url : url + "&page=" + n, keep);
      const batch = schema.array().parse(key ? z.record(z.string(), z.unknown()).parse(body)[key] : body);
      rows.push(...batch);
      if (!more || (until && batch.some(until))) return rows;
    }
  }

  /** undefined while checks are still to come or running, "old" when these start nothing. */
  private async completed(base: string, sha: string, since: number, isSelf: (user?: z.infer<typeof actor> | null) => boolean) {
    const commit = base + "/commits/" + sha;
    const checks = await this.list(commit + "/check-runs", check, KEEP.checks, "check_runs");
    if (checks.some(c => c.status !== "completed")) return;
    const statuses = await this.list(commit + "/status", status, KEEP.statuses, "statuses");
    if (statuses.some(s => s.state === "pending")) return;
    const at = Math.max(...checks.map(c => Date.parse(c.completed_at ?? "")), ...statuses.map(s => Date.parse(s.updated_at)));
    if (at === -Infinity) return;
    if (!(at > since)) return "old";
    const head = z.object({ author: actor.nullish(), committer: actor.nullish() }).parse((await this.page(commit, KEEP.commit)).body);
    if (isSelf(head.author) || isSelf(head.committer)) return "old";
    // GitHub lists a job only when it can start: until then only its workflow says that more is to come.
    const runs = await this.list(base + "/actions/runs?head_sha=" + sha, workflow, KEEP.workflows, "workflow_runs");
    if (runs.some(r => isSelf(r.actor) || isSelf(r.triggering_actor))) return "old";
    if (runs.some(r => r.status && r.status !== "completed")) return;
    // A status names its author only by picture. One the bot set itself must not start it again.
    const { avatar_url: own } = z.object({ avatar_url: z.string().nullish() }).parse(this.now.get("user")!.body);
    const outcome = Math.max(0, ...checks.map(c => Date.parse(c.completed_at ?? "")), ...statuses.filter(s => !own || s.avatar_url !== own).map(s => Date.parse(s.updated_at)));
    return { at, outcome, conclusions: [...checks.map(c => c.conclusion), ...statuses.map(s => s.state)] };
  }

  /** One read of a repository at a time. The next one asks again only for the pages this one used. */
  async read(repo: string, events: Set<Watch["event"]>, since: number, checksFrom = since, settled: (id: string) => boolean = () => false): Promise<PullRead> {
    this.last = this.pages.get(repo) ?? new Map();
    this.now = new Map();
    try {
      const found = await this.events(repo, events, since, checksFrom, settled);
      this.last = new Map();
      return found;
    } finally {
      this.pages.set(repo, new Map([...this.last, ...this.now]));
    }
  }

  private async events(repo: string, events: Set<Watch["event"]>, since: number, checksFrom: number, settled: (id: string) => boolean): Promise<PullRead> {
    const base = "repos/" + repo;
    const login = actor.parse((await this.page("user", KEEP.user)).body).login.toLowerCase();
    const readAt = this.pcNow() + this.skew!;
    const isSelf = (user?: z.infer<typeof actor> | null) => user?.login.toLowerCase() === login;
    const privateRepo = z.object({ private: z.boolean() }).parse((await this.page(base, KEEP.repo)).body).private;
    const allowed = (row: z.infer<typeof author>) => row.user && !isSelf(row.user) &&
      (privateRepo || writers.has(row.author_association ?? ""));
    const pulls = await this.list(base + "/pulls?state=all&sort=updated&direction=desc", pull, KEEP.pulls, undefined,
      pr => Date.parse(pr.updated_at) < since);
    const byNumber = new Map(pulls.map(pr => [pr.number, pr]));
    const pushes: { ref: string; head: string; at: number; self: boolean }[] = [];
    // Checks can finish without changing the pull request's updated_at.
    if (events.has("checks")) {
      for (const pr of await this.list(base + "/pulls?state=open", pull, KEEP.pulls)) byNumber.set(pr.number, pr);
      for (const row of await this.list(base + "/events", activity, KEEP.events, undefined, row => Date.parse(row.created_at) < since)) {
        if (row.type !== "PushEvent") continue;
        const parsed = push.safeParse(row.payload);
        if (parsed.success) pushes.push({ ...parsed.data, at: Date.parse(row.created_at), self: isSelf(row.actor) });
      }
    }
    const result: PullEvent[] = [];
    const closed = new Map<string, number>();
    const own = new Map<string, number>();
    const wereOld = this.oldChecks.get(repo);
    const old = new Map<string, number>();
    for (const pr of byNumber.values()) {
      const number = pr.number;
      if (pr.state === "closed" && pr.closed_at) closed.set(repo + "/" + number, Date.parse(pr.closed_at));
      const idOf = (id: string) => repo + "/" + number + "/" + id;
      const add = (event: Watch["event"], id: string, at: number, extra: Record<string, string | (string | null | undefined)[] | null | undefined> = {}) => {
        if (!(at > (event === "checks" ? checksFrom : since)) || at <= (closed.get(repo + "/" + number) ?? -Infinity)) return;
        const data = JSON.stringify({
          event, url: `https://github.com/${repo}/pull/${number}`, title: watched ? pr.title.slice(0, 500) : undefined, ...extra,
        });
        result.push({ event, id: idOf(id), at, data: redactSecretsInText(data) });
      };
      const watched = allowed(pr) || isSelf(pr.user);
      if (events.has("opened") && watched) add("opened", "open", Date.parse(pr.created_at ?? ""));
      if (isSelf(pr.user)) own.set(idOf("open"), Date.parse(pr.created_at ?? "") - this.skew!);
      if (events.has("comment") && Date.parse(pr.updated_at) >= since) {
        const comments = await this.list(`${base}/issues/${number}/comments`, response, KEEP.responses);
        const reviews = await this.list(`${base}/pulls/${number}/reviews`, response, KEEP.responses);
        const lines = await this.list(`${base}/pulls/${number}/comments`, response, KEEP.responses);
        for (const row of comments) {
          if (allowed(row)) add("comment", "comment/" + row.id, Date.parse(row.created_at ?? ""), { comment: row.body?.slice(0, 4000) });
        }
        for (const row of reviews) {
          if (!row.submitted_at || !allowed(row)) continue;
          const inline = lines.filter(line => line.pull_request_review_id === row.id && allowed(line));
          add("comment", "review/" + row.id, Date.parse(row.submitted_at), {
            review: row.state, comment: [row, ...inline].map(x => x.body).filter(Boolean).join("\n").slice(0, 4000),
          });
        }
        for (const row of lines) {
          if (row.pull_request_review_id && reviews.some(r => r.id === row.pull_request_review_id)) continue;
          if (allowed(row)) add("comment", "line/" + row.id, Date.parse(row.created_at ?? ""), { comment: row.body?.slice(0, 4000) });
        }
      }
      if (!events.has("checks") || !watched || (pr.state !== "open" && Date.parse(pr.updated_at) < since)) continue;
      const heads = new Set([pr.head.sha]);
      const branch = "refs/heads/" + pr.head.ref;
      // The pushes read are this repository's own; a fork may have a branch of the same name.
      const here = pr.head.repo?.full_name.toLowerCase() === repo;
      // A newer push may have replaced a checked head while this PC slept.
      if (here) {
        for (const p of pushes) {
          if (p.ref === branch && p.at >= Date.parse(pr.created_at ?? "") &&
              (!pr.closed_at || p.at <= Date.parse(pr.closed_at))) heads.add(p.head);
        }
      }
      for (const sha of heads) {
        const id = idOf("checks/" + sha);
        // Only a push to this pull request's own branch says who pushed its commit.
        if (here && pushes.some(p => p.head === sha && p.self && p.ref === branch)) continue;
        // A later check or a re-run can still change an outcome that started a bot.
        const left = wereOld?.get(id) ?? (settled(id) ? OLD_CHECKS_PASSES - 1 : 0);
        if (left > 0) {
          old.set(id, left - 1);
          for (const [path, page] of this.last) if (path.includes(sha)) this.now.set(path, page);
          continue;
        }
        const done = await this.completed(base, sha, checksFrom, isSelf);
        if (done === "old") old.set(id, OLD_CHECKS_PASSES - 1);
        else if (!done) old.set(id, 0);
        else add("checks", "checks/" + sha + "/" + done.outcome, done.at, { sha, conclusions: done.conclusions });
      }
    }
    this.oldChecks.set(repo, old);
    return { at: readAt, events: result.sort((a, b) => a.at - b.at), closed, own };
  }
}
