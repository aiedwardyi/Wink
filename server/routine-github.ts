import { z } from "zod";
import type { RoutineRequestSchedule } from "../shared/routine-request.ts";
import { ghRun, type MapGh } from "./map-pr.ts";
import { redactSecretsInText } from "./redact.ts";

type Watch = Extract<RoutineRequestSchedule, { type: "github" }>;
export interface GithubOptions {
  device: string;
  owns: (botId: string) => boolean;
  gh?: MapGh;
}

export interface PullEvent {
  event: Watch["event"];
  id: string;
  at: number;
  data: string;
}

const actor = z.object({ login: z.string().min(1) });
const author = z.object({ user: actor.nullish(), author_association: z.string().optional(), created_at: z.string().optional() });
const commitId = z.string().regex(/^[a-f0-9]{40}$/);
const pull = author.extend({
  number: z.number().int().positive(), title: z.string(), updated_at: z.string(),
  state: z.string(), closed_at: z.string().nullish(),
  head: z.object({ sha: commitId, ref: z.string().optional(), repo: z.object({ full_name: z.string() }).nullish() }),
});
const activity = z.object({ type: z.string(), created_at: z.string(), actor: actor.nullish(), payload: z.unknown() });
const push = z.object({ head: commitId, ref: z.string() });
const response = author.extend({
  id: z.number().int(), body: z.string().nullish(), submitted_at: z.string().nullish(),
  pull_request_review_id: z.number().nullish(), state: z.string().optional(),
});
const check = z.object({
  status: z.string(), completed_at: z.string().nullish(), conclusion: z.string().nullish(),
  app: z.object({ slug: z.string().optional() }).nullish(),
});
const status = z.object({ state: z.string(), updated_at: z.string() });
const writers = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

type Page = { tag?: string; more: boolean; body: unknown };

export function githubProblem(error: unknown): string {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") return "Install GitHub CLI on this PC to start this routine.";
  if (/gh auth login|HTTP 401|not logged in|not authenticated/i.test(String(error))) return "Sign in to GitHub CLI on this PC to start this routine.";
  return "Wink couldn’t read this GitHub repository and will try again in a minute.";
}

export class GithubReader {
  private pages = new Map<string, Page>();
  private readonly gh: MapGh;

  constructor(gh: MapGh = ghRun) {
    this.gh = gh;
  }

  private async page(path: string): Promise<Page> {
    const cached = this.pages.get(path);
    const args = ["api", "--hostname", "github.com", "--include"];
    if (cached?.tag) args.push("-H", "If-None-Match: " + cached.tag);
    let raw: string;
    try {
      raw = await this.gh(process.cwd(), [...args, path]);
    } catch (error) {
      // gh reports 304 as a nonzero exit on some versions.
      if (cached && /HTTP 304\b/.test(String(error))) return cached;
      throw error;
    }
    if (cached && /^HTTP\/\S+ 304\b/.test(raw)) return cached;
    const headers = raw.split(/\r?\n\r?\n/, 1)[0];
    if (!/^HTTP\/\S+ 200\b/.test(headers)) throw new Error("Unexpected GitHub response");
    const page = {
      tag: /^etag: *(.+)$/im.exec(headers)?.[1].trim(),
      more: /^link: .*rel="next"/im.test(headers),
      body: JSON.parse(raw.slice(headers.length)),
    };
    this.pages.set(path, page);
    if (this.pages.size > 128) this.pages.delete(this.pages.keys().next().value!);
    return page;
  }

  private async list<T>(path: string, schema: z.ZodType<T>, key?: string, until?: (row: T) => boolean): Promise<T[]> {
    const rows: T[] = [];
    const url = path + (path.includes("?") ? "&" : "?") + "per_page=100";
    for (let n = 1; ; n++) {
      const { body, more } = await this.page(n === 1 ? url : url + "&page=" + n);
      const batch = schema.array().parse(key ? z.record(z.string(), z.unknown()).parse(body)[key] : body);
      rows.push(...batch);
      if (!more || (until && batch.some(until))) return rows;
    }
  }

  private async completed(base: string, sha: string, since: number, isSelf: (user?: z.infer<typeof actor> | null) => boolean) {
    const commit = base + "/commits/" + sha;
    const checks = await this.list(commit + "/check-runs", check, "check_runs");
    if (checks.some(c => c.status !== "completed")) return;
    const statuses = await this.list(commit + "/status", status, "statuses");
    if (statuses.some(s => s.state === "pending")) return;
    const at = Math.max(...checks.map(c => Date.parse(c.completed_at ?? "")), ...statuses.map(s => Date.parse(s.updated_at)));
    if (!(at > since)) return;
    const head = z.object({ author: actor.nullish(), committer: actor.nullish() }).parse((await this.page(commit)).body);
    if (isSelf(head.author) || isSelf(head.committer)) return;
    if (checks.some(c => c.app?.slug === "github-actions")) {
      const runs = await this.list(base + "/actions/runs?head_sha=" + sha,
        z.object({ actor: actor.nullish(), triggering_actor: actor.nullish() }), "workflow_runs");
      if (runs.some(r => isSelf(r.actor) || isSelf(r.triggering_actor))) return;
    }
    return { at, conclusions: [...checks.map(c => c.conclusion), ...statuses.map(s => s.state)] };
  }

  async read(repo: string, events: Set<Watch["event"]>, since: number): Promise<PullEvent[]> {
    const base = "repos/" + repo;
    const login = actor.parse((await this.page("user")).body).login.toLowerCase();
    const isSelf = (user?: z.infer<typeof actor> | null) => user?.login.toLowerCase() === login;
    const privateRepo = z.object({ private: z.boolean() }).parse((await this.page(base)).body).private;
    const trusted = (row: z.infer<typeof author>) => isSelf(row.user) || (row.user && (privateRepo || writers.has(row.author_association ?? "")));
    const allowed = (row: z.infer<typeof author>) => !isSelf(row.user) && trusted(row);
    const pulls = await this.list(base + "/pulls?state=all&sort=updated&direction=desc", pull, undefined,
      pr => Date.parse(pr.updated_at) < since);
    const byNumber = new Map(pulls.map(pr => [pr.number, pr]));
    const pushes: { ref: string; head: string; at: number; self: boolean }[] = [];
    // Checks can finish without changing the pull request's updated_at.
    if (events.has("checks")) {
      for (const pr of await this.list(base + "/pulls?state=open", pull)) byNumber.set(pr.number, pr);
      for (const row of await this.list(base + "/events", activity, undefined, row => Date.parse(row.created_at) < since)) {
        if (row.type !== "PushEvent") continue;
        const parsed = push.safeParse(row.payload);
        if (parsed.success) pushes.push({ ...parsed.data, at: Date.parse(row.created_at), self: isSelf(row.actor) });
      }
    }
    const result: PullEvent[] = [];
    for (const pr of byNumber.values()) {
      const number = pr.number;
      const add = (event: Watch["event"], id: string, at: number, extra: Record<string, unknown> = {}) => {
        if (!(at > since)) return;
        const data = JSON.stringify({
          event, url: `https://github.com/${repo}/pull/${number}`,
          // A trusted person can comment on an outsider's pull request.
          title: trusted(pr) ? pr.title.slice(0, 500) : undefined, ...extra,
        });
        result.push({ event, id: repo + "/" + number + "/" + id, at, data: redactSecretsInText(data) });
      };
      if (events.has("opened") && allowed(pr)) add("opened", "open", Date.parse(pr.created_at ?? ""));
      if (events.has("comment") && Date.parse(pr.updated_at) >= since) {
        const comments = await this.list(`${base}/issues/${number}/comments`, response);
        const reviews = await this.list(`${base}/pulls/${number}/reviews`, response);
        const lines = await this.list(`${base}/pulls/${number}/comments`, response);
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
      if (!events.has("checks") || !allowed(pr) || (pr.state !== "open" && Date.parse(pr.updated_at) < since)) continue;
      const heads = new Set([pr.head.sha]);
      // A newer push may have replaced a checked head while this PC slept.
      if (pr.head.repo?.full_name.toLowerCase() === repo) {
        for (const p of pushes) {
          if (p.ref === "refs/heads/" + pr.head.ref && p.at >= Date.parse(pr.created_at ?? "") &&
              (!pr.closed_at || p.at <= Date.parse(pr.closed_at))) heads.add(p.head);
        }
      }
      for (const sha of heads) {
        if (pushes.some(p => p.head === sha && p.self)) continue;
        const done = await this.completed(base, sha, since, isSelf);
        if (done) add("checks", "checks/" + sha, done.at, { sha, conclusions: done.conclusions });
      }
    }
    return result.sort((a, b) => a.at - b.at);
  }
}
