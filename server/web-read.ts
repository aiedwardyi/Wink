// web_read's ladder: steps 0-2 run here, step 3 is a hint to the calling bot,
// steps 4-5 run from the agents proxy through ask_bot, step 6 is the honest stop.
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";

import { markPage, WEB_READ_FIRST_MARK, WEB_READ_OWN_TOOL, WEB_READ_PANE_OWN_TOOL, WEB_READ_PANE_SEARCH_ONLY, WEB_READ_SEARCH_ONLY, WEB_READ_STOP, type WebReadReader, type WebReadResult } from "../shared/web-read.ts";
import { json, readBody } from "./http-helpers.ts";
import { arxivRoute, type ArxivRoute } from "./web-read-arxiv.ts";
import { githubIssueText, githubReleasesText, githubRepoText, githubRoute, type GithubRoute } from "./web-read-github.ts";
import { hnItemText, hnRoute, hnSearchText, type HnRoute } from "./web-read-hn.ts";
import { MAX_BODY_BYTES, nodeTransport, refusedTarget, type Hop, type Transport } from "./web-read-net.ts";
import { parseRobots, robotsAllows, type RobotsRule } from "./web-read-robots.ts";
import { bodyText, capText, challengeReason, htmlToText, pageView, partAsk, pdfToText, TEXT_CAP, type PartAsk } from "./web-read-text.ts";

const BROWSER_HEADERS: Readonly<Record<string, string>> = {
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,application/pdf;q=0.8,*/*;q=0.5",
  "accept-language": "en-US,en;q=0.9",
  "accept-encoding": "gzip, deflate, br",
};
const CACHE_MS = 15 * 60_000;
export const SITE_BUDGET = 3;
const SITE_WINDOW_MS = 60_000;
export const PAUSE_429_MS = 10 * 60_000;
const HOP_MS = 10_000;
/** One deadline for all of Wink's own requests in a read: robots.txt, YouTube, the page and every redirect. */
export const READ_DEADLINE_MS = 30_000;
// RFC 9309: a cached robots.txt is good for a day.
const ROBOTS_CACHE_MS = 24 * 60 * 60_000;
export const ROBOTS_ROWS = 300;
const MAX_HOPS = 5;
export const CACHE_ROWS = 300;
/** Estimated tokens of web text one bot reply may pull in, or a quarter of the bot's context window when that is less; past it a read returns one short line. */
export const READ_STOP_TOKENS = 64_000;
const READ_STOP_SHARE = 0.25;
/** A reply's reads past this get one note to open more only if the answer needs it. */
export const READ_WARN_TOKENS = 6_000;
// One part's most estimated tokens: a read in flight holds this much of what the reply has left until it lands.
const PART_TOKENS = TEXT_CAP;
/** The longest first read the tool path sends: its label and the longest capped read a request body can carry (1 MB). */
const FIRST_READ_MAX = WEB_READ_FIRST_MARK.length + capText("x".repeat(1_000_000)).length;
// Provider-side readers that got through where Wink's own fetch could not (RESULT.md: Grok 6/6, Codex 5/6).
const READER_ENGINES: readonly string[] = ["grokAgent", "codex"];
/** The only routes the tool path remembers: `reader:<engine>` or `search:<engine>`. */
const REMEMBER_ROUTE = new RegExp(`^(reader|search):(${READER_ENGINES.join("|")})$`);

export function siteKey(hostname: string): string {
  const host = hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (isIP(host)) return host;
  const labels = host.split(".");
  const second = labels.at(-2) ?? "";
  const keep = labels.length > 2 && (labels.at(-1) ?? "").length === 2 && /^(co|com|org|net|ac|gov|edu|or|ne|go)$/.test(second) ? 3 : 2;
  return labels.slice(-keep).join(".");
}

const isLinkedIn = (hostname: string) => siteKey(hostname) === "linkedin.com" || siteKey(hostname) === "lnkd.in";

const CUT: Record<Exclude<Hop["truncated"], false>, string> = { over: "page over 2 MB, read the first 2 MB", dropped: "the connection broke off", stalled: "the page stopped sending or was too slow" };
/** Why a body is only half of its page, or null; past the size cap its first 2 MB count as the page. */
const brokeOff = ({ truncated }: Hop) => (truncated && truncated !== "over" ? CUT[truncated] : null);

/** Per-site politeness: at most SITE_BUDGET requests a minute, and a 429 pauses the site for 10 minutes. */
class SiteGate {
  private hits = new Map<string, number[]>();
  private paused = new Map<string, number>();
  private now: () => number;
  constructor(now: () => number) {
    this.now = now;
  }

  /** Why a site paused after a 429 gets no request now, or null. */
  held(hostname: string): string | null {
    const site = siteKey(hostname);
    const until = this.paused.get(site) ?? 0;
    const now = this.now();
    return until > now ? `${site} answered 429 (too many requests), so Wink leaves it alone for ${Math.ceil((until - now) / 60_000)} more min` : null;
  }

  admit(hostname: string): string | null {
    const paused = this.held(hostname);
    if (paused) return paused;
    const site = siteKey(hostname);
    const now = this.now();
    const recent = (this.hits.get(site) ?? []).filter((at) => now - at < SITE_WINDOW_MS);
    if (recent.length >= SITE_BUDGET) {
      this.hits.set(site, recent);
      return `polite limit reached (${SITE_BUDGET} requests a minute to ${site})`;
    }
    recent.push(now);
    this.hits.set(site, recent);
    return null;
  }

  pause(hostname: string): void {
    this.paused.set(siteKey(hostname), this.now() + PAUSE_429_MS);
  }
}

/** `half`: the page broke off; kept only to stand in when reading it anew brings nothing. `borrowed`: another bot's reader or search found it (remember), never Wink's own fetch. */
type Step = { ok: boolean; route: string; text: string; tried: string[]; final?: boolean; keep?: boolean; half?: boolean; searchOnly?: boolean; first?: string; borrowed?: boolean };
type Got = { hop: Hop; url: URL } | { error: string; final?: boolean; gated?: boolean; searchOnly?: boolean };
/** `site`: every hop must stay on this site (siteKey). */
type GetOpts = { admitted?: Set<string>; body?: Buffer; deadline?: AbortSignal; robots?: boolean; site?: string };

export function youtubeId(url: URL): string | null {
  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, "");
  if (host === "youtu.be") return url.pathname.slice(1).split("/")[0] || null;
  if (host !== "youtube.com" && host !== "youtube-nocookie.com") return null;
  if (url.pathname === "/watch") return url.searchParams.get("v");
  return url.pathname.match(/^\/(?:shorts|live|embed|v)\/([\w-]{6,})/)?.[1] ?? null;
}

function captionText(body: string): string {
  try {
    const events = (JSON.parse(body) as { events?: Array<{ segs?: Array<{ utf8?: string }> }> }).events ?? [];
    return events.map((event) => (event.segs ?? []).map((seg) => seg.utf8 ?? "").join("")).join(" ").replace(/\s+/g, " ").trim();
  } catch {
    return [...body.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/g)].map((match) => match[1]!.replace(/&amp;#39;|&#39;/g, "'").replace(/&amp;/g, "&").replace(/&quot;/g, '"')).join(" ").replace(/\s+/g, " ").trim();
  }
}

// YouTube's player API, asked as its Android app (the web client gets no playable answer without a browser token).
const YT_PLAYER_URL = "https://www.youtube.com/youtubei/v1/player";
const YT_CLIENT = { clientName: "ANDROID", clientVersion: "20.10.38", hl: "en" };

type CaptionTrack = { baseUrl?: string; languageCode?: string; kind?: string };
type PlayerResponse = { videoDetails?: { title?: string; author?: string; shortDescription?: string }; captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: CaptionTrack[] } } };

export interface WebReaderDeps {
  transport?: Transport;
  now?: () => number;
  /** Defaults to READ_DEADLINE_MS. */
  deadlineMs?: number;
  /** Bots this caller could borrow for step 4. */
  readers?: () => Array<WebReadReader & { busy: boolean; hidden?: boolean }>;
}

export function createWebReader(deps: WebReaderDeps = {}) {
  const transport = deps.transport ?? nodeTransport;
  const now = deps.now ?? Date.now;
  const gate = new SiteGate(now);
  const cache = new Map<string, { step: Step; at: number }>();
  const inflight = new Map<string, Promise<Step>>();
  const robotsCache = new Map<string, { rules: RobotsRule[]; at: number }>();
  const deadlineMs = deps.deadlineMs ?? READ_DEADLINE_MS;
  const overDeadline = `stopped: one read gets ${deadlineMs / 1000} s in all`;
  // GitHub's API allows 60 reads an hour without sign-in; once used up, reads skip it until it resets.
  let githubApiUntil = 0;

  /** GET with redirects checked hop by hop; with `body`, one POST that is never redirected. */
  async function get(start: URL, label: string, opts: GetOpts = {}): Promise<Got> {
    let current = start;
    const seen = new Set<string>();
    // One read spends one unit of a site's budget; its redirects within that site are free.
    const admitted = opts.admitted ?? new Set<string>();
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      const refused = refusedTarget(current);
      if (refused) return { error: `redirected to ${refused}, not followed`, final: true };
      if (isLinkedIn(current.hostname)) return { error: "redirected to linkedin.com, which Wink never fetches (search results only)", searchOnly: true };
      if (opts.site && siteKey(current.hostname) !== opts.site) return { error: `redirected off ${opts.site}, not followed` };
      if (opts.deadline?.aborted) return { error: overDeadline };
      if (seen.has(current.href)) return { error: "redirect loop" };
      seen.add(current.href);
      if (!admitted.has(siteKey(current.hostname))) {
        const held = gate.admit(current.hostname);
        if (held) return { error: held, gated: true };
        admitted.add(siteKey(current.hostname));
      }
      if (opts.robots) {
        const closed = await robotsVerdict(current, admitted, opts.deadline, opts.site);
        if (closed) return { error: closed };
      }
      // A 429 from another read can pause the site while this one waited.
      const paused = gate.held(current.hostname);
      if (paused) return { error: paused, gated: true };
      const signal = opts.deadline ? AbortSignal.any([AbortSignal.timeout(HOP_MS), opts.deadline]) : AbortSignal.timeout(HOP_MS);
      let got: Hop;
      try {
        got = opts.body
          ? await transport(current, { ...BROWSER_HEADERS, "content-type": "application/json" }, signal, opts.body)
          : await transport(current, { ...BROWSER_HEADERS }, signal);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "EPRIVATE") return { error: "the site name points to a private address, not read", final: true };
        if (opts.deadline?.aborted) return { error: overDeadline };
        if ((error as Error).name === "TimeoutError" || (error as Error).name === "AbortError") return { error: `no answer in ${HOP_MS / 1000} s` };
        return { error: `network error (${code ?? (error as Error).message})` };
      }
      const location = got.status >= 300 && got.status < 400 ? got.headers.location : undefined;
      if (!location) return { hop: got, url: current };
      if (opts.body) return { error: `redirected (HTTP ${got.status}), not followed` };
      try {
        current = new URL(location, current);
      } catch {
        return { error: `${label}: bad redirect`, final: true };
      }
    }
    return { error: `more than ${MAX_HOPS} redirects` };
  }

  /** Why robots.txt closes this path to Wink, or null. One fetch per origin, cached a day; a 5xx or unreachable file counts as closed (RFC 9309). */
  async function robotsVerdict(url: URL, admitted: Set<string>, deadline?: AbortSignal, site?: string): Promise<string | null> {
    const label = "robots.txt";
    let hit = robotsCache.get(url.origin);
    if (!hit || now() - hit.at >= ROBOTS_CACHE_MS) {
      const got = await get(new URL("/robots.txt", url.origin), label, { admitted, deadline, site });
      if ("error" in got) return `${label}: ${got.error}${got.gated ? "" : ", so the site counts as closed to automated reads"}`;
      const { status } = got.hop;
      if (status === 429) {
        gate.pause(got.url.hostname);
        return `${label}: HTTP 429, ${siteKey(got.url.hostname)} paused for 10 min, no retry`;
      }
      if (status >= 500) return `${label}: HTTP ${status}, so the site counts as closed to automated reads`;
      // Short of the size cap, a cut-off file may be missing this path's rule: unreachable, not permission.
      if (status < 300 && got.hop.truncated && got.hop.body.length < MAX_BODY_BYTES) return `${label}: the file was cut off mid-read, so the site counts as closed to automated reads`;
      // A missing or refused robots.txt (4xx) sets no rules.
      hit = { rules: status >= 200 && status < 300 ? parseRobots(got.hop.body.toString("utf8")) : [], at: now() };
      robotsCache.delete(url.origin);
      robotsCache.set(url.origin, hit);
      if (robotsCache.size > ROBOTS_ROWS) robotsCache.delete(robotsCache.keys().next().value!);
    }
    return robotsAllows(hit.rules, url.pathname + url.search) ? null : `${label}: ${url.hostname} asks automated readers not to open ${url.pathname}`;
  }

  /** Caption text for a player response, read from the caption link it carries; `stop` means the next path would not help. */
  async function captions(player: PlayerResponse | null, label: string, admitted: Set<string>, deadline: AbortSignal): Promise<Step & { meta?: string; stop?: boolean }> {
    const details = player?.videoDetails ?? {};
    const head = [details.title ? `# ${details.title}` : "", details.author ? `Channel: ${details.author}` : ""].filter(Boolean).join("\n");
    const meta = [head, details.shortDescription ? `Description:\n${details.shortDescription}` : ""].filter(Boolean).join("\n\n");
    const listed = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    const tracks = Array.isArray(listed) ? listed.filter((t) => t instanceof Object) : [];
    const english = (t: CaptionTrack) => String(t.languageCode ?? "").startsWith("en");
    const track = tracks.find((t) => english(t) && !t.kind) ?? tracks.find(english) ?? tracks[0];
    if (!track?.baseUrl) return { ok: false, route: "youtube", text: "", meta, stop: Boolean(details.title) && Array.isArray(listed), tried: [`${label}: ${details.title && Array.isArray(listed) ? "this video has no captions" : "no video data"}`] };
    let captionUrl: URL;
    try {
      captionUrl = new URL(track.baseUrl, "https://www.youtube.com");
    } catch {
      return { ok: false, route: "youtube", text: "", meta, tried: [`${label}: bad caption link`] };
    }
    if (siteKey(captionUrl.hostname) !== "youtube.com") return { ok: false, route: "youtube", text: "", meta, tried: [`${label}: caption link points off youtube.com, not followed`] };
    captionUrl.searchParams.set("fmt", "json3");
    const caption = await get(captionUrl, label, { admitted, deadline, site: "youtube.com" });
    if ("error" in caption) return { ok: false, route: "youtube", text: "", meta, stop: caption.gated || caption.final, tried: [`${label}: ${caption.error}`] };
    if (caption.hop.status === 429) {
      gate.pause(caption.url.hostname);
      return { ok: false, route: "youtube", text: "", meta, stop: true, tried: [`${label}: HTTP 429, youtube.com paused for 10 min, no retry`] };
    }
    const broke = caption.hop.status === 200 && brokeOff(caption.hop);
    if (broke) return { ok: false, route: "youtube", text: "", meta, tried: [`${label}: ${broke}`] };
    const transcript = caption.hop.status === 200 ? captionText(caption.hop.body.toString("utf8")) : "";
    if (!transcript) return { ok: false, route: "youtube", text: "", meta, keep: true, tried: [`${label}: YouTube sent no caption text (HTTP ${caption.hop.status}; it can require a token plain reads don't have)`] };
    return { ok: true, route: "youtube-captions", text: `${head}\n\nTranscript (${track.languageCode ?? "?"}${track.kind === "asr" ? ", auto-generated" : ""}):\n${transcript}`, keep: true, tried: [`${label}: ok, ${transcript.length.toLocaleString("en-US")} chars`] };
  }

  async function youtube(id: string, deadline: AbortSignal): Promise<Step & { meta?: string }> {
    const label = "step 1 YouTube captions";
    // However many of these requests run, one read spends one unit of youtube.com's budget.
    const admitted = new Set<string>();
    const watch = new URL(`https://www.youtube.com/watch?v=${encodeURIComponent(id)}&hl=en`);
    // The robots.txt check for the video page also covers the player API and caption links.
    const held = gate.admit(watch.hostname);
    if (held) return { ok: false, route: "youtube", text: "", tried: [`${label}: ${held}`] };
    admitted.add(siteKey(watch.hostname));
    const closed = await robotsVerdict(watch, admitted, deadline);
    if (closed) return { ok: false, route: "youtube", text: "", tried: [`${label}: ${closed}`] };
    const paused = (url: URL) => {
      gate.pause(url.hostname);
      return { ok: false, route: "youtube", text: "", tried: [`${label}: HTTP 429, youtube.com paused for 10 min, no retry`] };
    };

    // First YouTube's own player API: its caption links work without the token the watch page's links now need.
    const api = await get(new URL(`${YT_PLAYER_URL}?prettyPrint=false`), `${label} (player API)`, { admitted, deadline, body: Buffer.from(JSON.stringify({ context: { client: YT_CLIENT }, videoId: id })) });
    const tried: string[] = [];
    let fromApi: Step & { meta?: string; stop?: boolean } = { ok: false, route: "youtube", text: "", tried: [] };
    if ("error" in api) {
      if (api.gated || api.final) return { ok: false, route: "youtube", text: "", tried: [`${label}: ${api.error}`] };
      tried.push(`${label} (player API): ${api.error}`);
    } else if (api.hop.status === 429) {
      return paused(api.url);
    } else if (api.hop.status !== 200) {
      tried.push(`${label} (player API): HTTP ${api.hop.status}`);
    } else {
      let player: PlayerResponse | null = {};
      try {
        player = JSON.parse(api.hop.body.toString("utf8")) as PlayerResponse | null;
      } catch {}
      fromApi = await captions(player, `${label} (player API)`, admitted, deadline);
      if (fromApi.ok || fromApi.stop) return fromApi;
      tried.push(...fromApi.tried);
    }

    // Fallback, GET only: the watch page and the caption link it carries.
    const page = await get(watch, `${label} (watch page)`, { admitted, deadline, robots: true });
    if ("error" in page) return { ok: false, route: "youtube", text: "", meta: fromApi.meta, tried: [...tried, `${label} (watch page): ${page.error}`] };
    if (page.hop.status === 429) {
      const stop = paused(page.url);
      return { ...stop, meta: fromApi.meta, tried: [...tried, ...stop.tried] };
    }
    const html = page.hop.body.toString("utf8");
    let player: PlayerResponse = {};
    try {
      player = JSON.parse(html.match(/ytInitialPlayerResponse\s*=\s*(\{.+?\});\s*(?:var\s|<\/script)/s)?.[1] ?? "{}") as PlayerResponse;
    } catch {}
    const fromPage = await captions(player, `${label} (watch page)`, admitted, deadline);
    return { ...fromPage, meta: fromPage.meta || fromApi.meta, tried: [...tried, ...fromPage.tried] };
  }

  /** An HN thread or search read from the Algolia API, or why it failed (then the plain fetch runs). */
  async function hackerNews(hn: HnRoute, deadline: AbortSignal, admitted: Set<string>): Promise<Step | string> {
    const label = "step 1 HN API";
    const got = await get(hn.api, label, { admitted, robots: true, deadline, site: "algolia.com" });
    if ("error" in got) return `${label}: ${got.error}`;
    if (got.hop.status === 429) {
      gate.pause(got.url.hostname);
      return `${label}: HTTP 429, algolia.com paused for 10 min, no retry`;
    }
    if (got.hop.status !== 200) return `${label}: HTTP ${got.hop.status}`;
    let data: unknown;
    try {
      data = JSON.parse(got.hop.body.toString("utf8"));
    } catch {
      return `${label}: not JSON`;
    }
    const text = hn.kind === "item" ? hnItemText(data) : hnSearchText(data);
    if (!text) return `${label}: not an HN ${hn.kind}`;
    return { ok: true, route: `hn:${hn.kind}`, text, tried: [`${label}: ok, ${text.length.toLocaleString("en-US")} chars`], keep: true };
  }

  /** One GitHub API answer: its JSON on 200, its status otherwise, or why the API can't be used now. */
  async function githubJson(api: URL, label: string, deadline: AbortSignal, admitted: Set<string>): Promise<{ data: unknown } | { status: number } | string> {
    const limited = () => `${label}: GitHub's limit for reads without sign-in is used up, so Wink skips its API for ${Math.ceil((githubApiUntil - now()) / 60_000)} more min`;
    if (githubApiUntil > now()) return limited();
    const got = await get(api, label, { admitted, robots: true, deadline, site: "github.com" });
    if ("error" in got) return `${label}: ${got.error}`;
    const { status, headers } = got.hop;
    const spent = headers["x-ratelimit-remaining"] === "0";
    const reset = Number(headers["x-ratelimit-reset"]) * 1000;
    if (spent && Number.isFinite(reset)) githubApiUntil = Math.max(githubApiUntil, reset);
    if (status === 429 || (status === 403 && spent)) {
      githubApiUntil = Math.max(githubApiUntil, now() + PAUSE_429_MS);
      return limited();
    }
    if (status !== 200) return { status };
    try {
      return { data: JSON.parse(got.hop.body.toString("utf8")) };
    } catch {
      return `${label}: not JSON`;
    }
  }

  /** A GitHub repo, issue, PR, file or release list, or why it failed (then the plain fetch runs). */
  async function github(gh: GithubRoute, deadline: AbortSignal, admitted: Set<string>): Promise<Step | string> {
    if (gh.kind === "file") {
      const label = "step 1 GitHub raw file";
      const got = await get(gh.raw, label, { admitted, robots: true, deadline, site: "githubusercontent.com" });
      if ("error" in got) return `${label}: ${got.error}`;
      if (got.hop.status === 429) {
        gate.pause(got.url.hostname);
        return `${label}: HTTP 429, githubusercontent.com paused for 10 min, no retry`;
      }
      if (got.hop.status !== 200) return `${label}: HTTP ${got.hop.status}`;
      const broke = brokeOff(got.hop);
      if (broke) return `${label}: ${broke}`;
      if (got.hop.body.subarray(0, 8_000).includes(0)) return `${label}: not a text file`;
      const text = `# ${gh.name}: ${gh.path}\n\n${bodyText(got.hop.body, got.hop.headers["content-type"])}`;
      return { ok: true, route: "github:file", text, tried: [`${label}: ok, ${text.length.toLocaleString("en-US")} chars${got.hop.truncated ? ` (${CUT.over})` : ""}`], keep: true };
    }
    const label = "step 1 GitHub API";
    const first = await githubJson(gh.kind === "repo" ? gh.repo : gh.kind === "issue" ? gh.issue : gh.releases, label, deadline, admitted);
    if (typeof first === "string") return first;
    if (!("data" in first)) return `${label}: HTTP ${first.status}`;
    // The README, release and comments are extras: a repo or issue without them still reads.
    const notes: string[] = [];
    const extra = async (api: URL, what: string) => {
      const got = await githubJson(api, `${label} (${what})`, deadline, admitted);
      if (typeof got === "string") notes.push(got);
      return typeof got === "object" && "data" in got ? got.data : null;
    };
    // Checked before the extras, so an answer of the wrong shape spends no more of the hourly limit.
    let text = gh.kind === "repo" ? githubRepoText(first.data, null, null) : gh.kind === "issue" ? githubIssueText(first.data, []) : githubReleasesText(gh.name, first.data);
    if (!text) return `${label}: not a GitHub ${gh.kind}`;
    if (gh.kind === "repo") {
      const [readme, release] = await Promise.all([extra(gh.readme, "README"), extra(gh.release, "latest release")]);
      text = githubRepoText(first.data, readme, release) ?? text;
    } else if (gh.kind === "issue" && ((first.data as { comments?: unknown }).comments as number) > 0) {
      text = githubIssueText(first.data, await extra(gh.comments, "comments")) ?? text;
    }
    return { ok: true, route: `github:${gh.kind}`, text, tried: [`${label}: ok, ${text.length.toLocaleString("en-US")} chars`, ...notes], keep: true };
  }

  /** An arXiv paper: the HTML full text, else the abstract page or PDF the link named, else the other one. */
  async function arxiv(ax: ArxivRoute, deadline: AbortSignal): Promise<Step> {
    // However many of these requests run, one read spends one unit of arxiv.org's budget.
    const admitted = new Set<string>();
    const tried: string[] = [];
    let last: Step = { ok: false, route: "arxiv", text: "", tried: [] };
    let half: Step | undefined;
    for (const [kind, url] of ax.reads) {
      // Half of the full text says more than the abstract.
      if (half && kind === "abstract") continue;
      last = await fetchPage(url, deadline, admitted, `step 1 arXiv ${kind}`);
      tried.push(...last.tried);
      if (last.ok) {
        const text = kind === "abstract" ? `${last.text}\n\n[No HTML full text found. The PDF: ${ax.pdf.href}]` : last.text;
        return { ...last, route: `arxiv:${kind.toLowerCase()}`, text, tried };
      }
      if (last.half) half ??= last;
      if (last.searchOnly || deadline.aborted) break;
    }
    return { ...(half ?? last), tried };
  }

  async function fetchPage(url: URL, deadline: AbortSignal, admitted?: Set<string>, label = "step 2 fetch"): Promise<Step> {
    const got = await get(url, label, { admitted, robots: true, deadline });
    if ("error" in got) return { ok: false, route: "fetch", text: "", tried: [`${label}: ${got.error}`], final: got.final, searchOnly: got.searchOnly };
    const { hop, url: landed } = got;
    const type = (hop.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    const sniff = hop.body.subarray(0, 512).toString("latin1");
    const html = type.includes("html") || (!type && /^\s*<(!doctype|html|head|body)/i.test(sniff));
    // The server writes Content-Type, so only a plain media type is ever shown to the bot.
    const shownType = /^[a-z0-9][a-z0-9.+-]{0,39}\/[a-z0-9][a-z0-9.+-]{0,79}$/.test(type) ? type : "unknown type";
    // A page that came up to its </html> is whole, however its connection ended.
    const broke = html && /<\/html>/i.test(hop.body.subarray(-1_000).toString("latin1")) ? null : brokeOff(hop);
    const cut = broke ?? (hop.truncated === "over" ? CUT.over : "");
    const tried = (note: string) => [`${label}: ${note}${cut && ` (${cut})`}`];
    const half = (text: string): Step => ({ ok: false, route: "fetch:meta", text: `[Partial: only the start of the page was readable.]\n\n${markPage(text)}`, tried: tried(`only ${text.length.toLocaleString("en-US")} chars`), keep: true, half: true });
    if (hop.status === 429) {
      gate.pause(landed.hostname);
      return { ok: false, route: "fetch", text: "", tried: tried(`HTTP 429, ${siteKey(landed.hostname)} paused for 10 min, no retry`) };
    }
    if (hop.status === 404 || hop.status === 410) return { ok: false, route: "fetch", text: `The page does not exist (HTTP ${hop.status}).`, tried: tried(`HTTP ${hop.status}, page not found`), final: true, keep: true };
    const body = bodyText(hop.body, hop.headers["content-type"]);
    const page = html ? htmlToText(body) : null;
    const challenge = html && page ? challengeReason(body, landed, page.text, url) : null;
    if (challenge) return { ok: false, route: "fetch", text: "", tried: tried(`${challenge} (HTTP ${hop.status})`), keep: !broke };
    if (hop.status < 200 || hop.status >= 300) return { ok: false, route: "fetch", text: "", tried: tried(`HTTP ${hop.status}`), keep: hop.status < 500 };
    if (page) {
      const heading = page.title ? `# ${page.title}\n\n` : "";
      const { text } = page;
      if (broke && text) return half(heading + text);
      if (text.length >= 200) return { ok: true, route: "fetch", text: heading + text, tried: tried(`ok, ${text.length.toLocaleString("en-US")} chars`), keep: true };
      // Short text may be the whole page or what it shows until the real page loads ("Loading", "Please stand by."), with
      // or without scripts, and its words can't tell which. So whatever was found is kept, labeled partial (a title and
      // summary may be the site's, not this page's), and the ladder goes on.
      const found = [page.title && `# ${page.title}`, text, page.description].filter(Boolean).join("\n\n");
      if (found) {
        const [what, note] = text
          ? ["a short text, the whole page or what it shows before it loads, was", `only ${text.length.toLocaleString("en-US")} chars`]
          : page.description ? ["the page's title and summary were", "title and summary only"] : ["the page's title was", "title only"];
        return { ok: false, route: "fetch:meta", text: `[Partial: only ${what} readable.]\n\n${markPage(found)}`, tried: tried(note), keep: !broke };
      }
      return { ok: false, route: "fetch", text: "", tried: tried(broke ? "nothing readable" : "empty JavaScript page (no readable text without a browser)"), keep: !broke };
    }
    if (type === "application/pdf" || sniff.startsWith("%PDF")) {
      const { text, error } = await pdfToText(hop.body, deadline);
      if (broke && text) return half(text);
      if (text) return { ok: true, route: "fetch:pdf", text, tried: tried(`PDF, ${text.length.toLocaleString("en-US")} chars`), keep: true };
      if (deadline.aborted) return { ok: false, route: "fetch:pdf", text: "", tried: tried(`PDF not parsed within ${deadlineMs / 1000} s`) };
      const why = broke ? "PDF cut off, and a PDF needs its whole file" : hop.truncated ? "PDF cut off at 2 MB, and a PDF needs its whole file" : error ? `PDF not read: ${error}` : "PDF with no extractable text (scanned or unusual fonts)";
      return { ok: false, route: "fetch:pdf", text: "", tried: tried(why), keep: !broke };
    }
    if (/^text\/|json|xml|javascript|csv|yaml|markdown/.test(type)) {
      if (broke) return half(body);
      return { ok: true, route: "fetch", text: body, tried: tried(`ok, ${shownType}`), keep: true };
    }
    return { ok: false, route: "fetch", text: `Not a text page (${shownType}).`, tried: tried(`not a text page (${shownType}, ${Math.round(hop.body.length / 1024)} KB)`), final: true, keep: true };
  }

  async function ladder(url: URL): Promise<Step> {
    const deadline = AbortSignal.timeout(deadlineMs);
    const hn = hnRoute(url, now());
    const gh = hn ? null : githubRoute(url);
    if (hn || gh) {
      // A failed API read falls back to the same site (api.github.com is github.com's), which this read has already paid for.
      const admitted = new Set<string>();
      const read = hn ? await hackerNews(hn, deadline, admitted) : await github(gh!, deadline, admitted);
      if (typeof read !== "string") return read;
      const page = await fetchPage(url, deadline, admitted);
      return { ...page, tried: [read, ...page.tried] };
    }
    const ax = arxivRoute(url);
    if (ax) return arxiv(ax, deadline);
    const id = youtubeId(url);
    if (!id) return fetchPage(url, deadline);
    const video = await youtube(id, deadline);
    if (video.ok) return video;
    const partial = video.meta ? `[Partial: no transcript, only the video's title and description.]\n\n${markPage(video.meta)}` : "";
    return { ok: false, route: "youtube", text: partial, keep: video.keep, tried: [...video.tried, "step 2 fetch: skipped, the YouTube page itself has no transcript"] };
  }

  function pickReader(callerBotId: string): WebReadReader | undefined {
    const rank = (engine: string) => READER_ENGINES.indexOf(engine);
    const bots = deps.readers?.() ?? [];
    // Step 4 is another engine's web tools: the caller's own engine already failed at step 3.
    const own = bots.find((bot) => bot.botId === callerBotId)?.engine;
    // An empty engine is a caller whose provider is not ready (index.ts stores ""): which engine failed is unknown, so no other bot is known to differ.
    if (own === "") return undefined;
    const reader = bots
      .filter((bot) => bot.botId !== callerBotId && bot.engine !== own && !bot.busy && !bot.hidden && rank(bot.engine) >= 0)
      .sort((a, b) => rank(a.engine) - rank(b.engine))[0];
    return reader ? { botId: reader.botId, name: reader.name, engine: reader.engine } : undefined;
  }

  /**
   * `guest`: another person started this turn, so no step 4 and no cache writes.
   * `pane`: a worker pane's orbit-web: no step 4, and it neither reads nor replaces another bot's borrowed answer.
   */
  async function read(raw: string, opts: { ownToolFailed?: boolean; callerBotId?: string; guest?: boolean; pane?: boolean } = {}): Promise<WebReadResult & { later?: true }> {
    const trimmed = raw.trim();
    let url: URL;
    try {
      url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`);
    } catch {
      return { status: "blocked", url: trimmed, route: "refused", text: "That is not a web address.", tried: ["refused: not a URL"] };
    }
    const refused = refusedTarget(url);
    if (refused) return { status: "blocked", url: url.href, route: "refused", text: `Not read: ${refused}. web_read reads public http(s) pages only.`, tried: [`refused: ${refused}`] };
    const ask = partAsk(url.hash);
    url.hash = "";
    const key = url.href;
    const linkedIn = isLinkedIn(url.hostname);
    let step: Step;
    if (linkedIn) {
      step = { ok: false, route: "search-only", text: "", tried: ["steps 1-2: skipped, Wink never fetches linkedin.com pages (search results only)"] };
    } else {
      const hit = cache.get(key);
      const fresh = hit && now() - hit.at < CACHE_MS;
      const half = fresh && hit.step.half;
      const skip = opts.pane && fresh && hit.step.borrowed;
      if (fresh && !half && !skip) {
        step = { ...hit.step, tried: [`step 0 cache: read ${Math.round((now() - hit.at) / 60_000)} min ago`, ...hit.step.tried] };
      } else {
        const started = now();
        let pending = inflight.get(key);
        if (!pending) {
          pending = ladder(url).finally(() => inflight.delete(key));
          inflight.set(key, pending);
        }
        step = await pending;
        if (half && !step.text) step = { ...step, route: hit.step.route, text: hit.step.text };
        // A step-4 answer remembered while this read ran is newer: it stays.
        if (step.keep && !opts.guest && !skip && (cache.get(key)?.at ?? -Infinity) < started) store(key, step);
      }
    }
    // A redirect that lands on a never-fetch host makes the read search-only too.
    const searchOnly = linkedIn || step.searchOnly === true;
    if (step.ok) return served(key, step, ask);
    const tried = [...step.tried];
    const text = capText(step.text);
    if (step.final) return { status: "blocked", url: key, route: step.route, text, tried };
    if (opts.pane || !opts.ownToolFailed) {
      tried.push("step 3 your own web tool: not tried yet");
      const next = opts.pane ? (searchOnly ? WEB_READ_PANE_SEARCH_ONLY : WEB_READ_PANE_OWN_TOOL) : searchOnly ? WEB_READ_SEARCH_ONLY : WEB_READ_OWN_TOOL;
      return { status: "blocked", url: key, route: step.route, text, tried, next, ...(searchOnly ? { searchOnly } : {}) };
    }
    tried.push("step 3 your own web tool: failed");
    // A turn another person started in a room may not spend the host's other bots.
    const reader = opts.guest ? undefined : pickReader(opts.callerBotId ?? "");
    if (reader) return { status: "blocked", url: key, route: step.route, text, tried, reader, ...(searchOnly ? { searchOnly } : {}) };
    tried.push(opts.guest ? "step 4 cross-engine reader: skipped, another person started this turn" : "step 4 cross-engine reader: no free Codex or Grok bot to ask");
    return { status: "blocked", url: key, route: "stop", text: text ? `${text}\n\n${WEB_READ_STOP}` : WEB_READ_STOP, tried };
  }

  /** Every cache write: the oldest row leaves past CACHE_ROWS. */
  function store(key: string, step: Step): void {
    cache.delete(key);
    cache.set(key, { step, at: now() });
    if (cache.size > CACHE_ROWS) cache.delete(cache.keys().next().value!);
  }

  /** What a readable page hands the bot: the asked part, marked, and the line to the others. */
  function served(key: string, step: Step, ask: PartAsk | null): WebReadResult & { later?: true } {
    const view = pageView(step.text, ask, key);
    const text = (view.text ? markPage(view.text) : "") + view.line + (ask ? "" : (step.first ?? ""));
    return { status: "ok", url: key, route: step.route, text, tried: step.tried, ...(view.later ? { later: true as const } : {}) };
  }

  /** Step 4's answer, so the same URL is not read twice within the cache window; returns what the bot is handed now. */
  function remember(raw: string, route: string, text: string, first?: string): WebReadResult & { later?: true } {
    const step: Step = { ok: true, route, text, tried: [`${route}: read earlier`], keep: true, borrowed: true, ...(first ? { first: capText(first, FIRST_READ_MAX) } : {}) };
    let key = raw;
    try {
      const url = new URL(raw);
      url.hash = "";
      key = url.href;
      if (!refusedTarget(url) && !isLinkedIn(url.hostname) && text.trim()) store(key, step);
    } catch {}
    return served(key, step, null);
  }

  return { read, remember, gate };
}

export type WebReader = ReturnType<typeof createWebReader>;

/** Reads one room's guest turns may start per minute, all bots in the room together. */
export const GUEST_READS_PER_MINUTE = 6;
const GUEST_ROOMS = 300;

/**
 * The route the agents proxy calls. A guest turn (another person's text drives a room turn) is decided here from the
 * caller's own turn, not from the request body: it gets the same SSRF and site budgets, no step 4, no cache writes,
 * and a per-room read budget so a guest can't keep the host's PC fetching and parsing.
 */
export const readTokens = (text: string): number => Math.ceil(Buffer.byteLength(text, "utf8") / 3);

/** A reply's read stop for a bot with this context window: small local models get a quarter of theirs. */
export const readStop = (contextWindow?: number): number =>
  contextWindow && contextWindow > 0 ? Math.max(1, Math.min(READ_STOP_TOKENS, Math.floor(contextWindow * READ_STOP_SHARE))) : READ_STOP_TOKENS;

const kTokens = (tokens: number) => `~${tokens < 10_000 ? (tokens / 1000).toFixed(1) : Math.round(tokens / 1000)}k`;
const meter = (spent: number, warn: boolean) => `\n[Web pages read this reply: ${kTokens(spent)} tokens.${warn ? " Open more parts only if the answer needs them." : ""}]`;
// Room kept for the meter line: its longest form ("~10.0k").
const METER_TOKENS = readTokens(meter(9_999, true));

/** `text` cut to `tokens`, ending with where to go on in a later reply; null when not even that line fits. */
function fitRead(text: string, tokens: number, url: string, asked: string): string | null {
  if (readTokens(text) <= tokens) return text;
  const hash = URL.canParse(asked) ? new URL(asked).hash : "";
  const ask = partAsk(hash);
  const pointer = `\n[Cut at this reply's read stop. Continue at ${url}${ask && "find" in ask ? hash : `#p${ask?.part ?? 1}`} in a later reply.]`;
  const bytes = Buffer.from(text, "utf8");
  let end = tokens * 3 - Buffer.byteLength(pointer, "utf8");
  if (end <= 0) return null;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8") + pointer;
}

/**
 * `turn`: the caller's live reply and its bot's context window. A read's text counts against that reply, cached
 * parts too; with no live reply known, a bot's chat counts for CACHE_MS from its first read.
 */
export function webReadRoute(
  reader: WebReader,
  caller: (header: string | string[] | undefined) => { botId: string; threadId: string } | undefined,
  guestTurn: (botId: string, threadId: string) => boolean = () => false,
  now: () => number = Date.now,
  turn: (botId: string, threadId: string) => { turnId: string; contextWindow?: number } | undefined = () => undefined,
  readByGuests: (botId: string, threadId: string) => boolean = () => false,
) {
  const roomReads = new Map<string, number[]>();
  // `offered`: what a read that offered a borrowed reader charged, by URL; the reader's answer carries that text again.
  const replies = new Map<string, { spent: number; held: number; warned: boolean; at: number; offered: Map<string, number> }>();
  const replyOf = (botId: string, threadId: string) => {
    const live = turn(botId, threadId);
    const key = live ? `turn\0${live.turnId}` : `chat\0${botId}\0${threadId}`;
    let reply = replies.get(key);
    if (!reply || (!live && now() - reply.at >= CACHE_MS)) {
      reply = { spent: 0, held: 0, warned: false, at: now(), offered: new Map() };
      replies.set(key, reply);
      if (replies.size > CACHE_ROWS) replies.delete(replies.keys().next().value!);
    }
    return { reply, stop: readStop(live?.contextWindow) };
  };
  return async (req: IncomingMessage, res: ServerResponse) => {
    const source = caller(req.headers.authorization);
    if (!source) return json(res, 403, { error: "unknown sender" });
    const body = ((await readBody(req)) ?? {}) as { url?: unknown; own_tool_failed?: unknown; no_reader?: unknown; remember?: { route?: unknown; text?: unknown; first?: unknown } };
    const url = typeof body.url === "string" ? body.url : "";
    const guest = guestTurn(source.botId, source.threadId);
    const noReader = guest || readByGuests(source.botId, source.threadId);
    const remember = body.remember && typeof body.remember.text === "string" ? body.remember : undefined;
    if (remember && noReader) return json(res, 403, { error: "a guest turn can't add pages to the shared cache" });
    if (guest) {
      const at = now();
      const recent = (roomReads.get(source.threadId) ?? []).filter((t) => at - t < 60_000);
      if (recent.length >= GUEST_READS_PER_MINUTE) {
        const result: WebReadResult = {
          status: "blocked",
          url,
          route: "none",
          text: `This room's guest turns already started ${GUEST_READS_PER_MINUTE} page reads in the last minute; try again in a minute.`,
          tried: [`room budget: ${GUEST_READS_PER_MINUTE} reads a minute for guest turns, used up`],
        };
        return json(res, 200, result);
      }
      recent.push(at);
      roomReads.delete(source.threadId);
      roomReads.set(source.threadId, recent);
      if (roomReads.size > GUEST_ROOMS) roomReads.delete(roomReads.keys().next().value!);
    }
    const { reply, stop } = replyOf(source.botId, source.threadId);
    if (remember) {
      reply.spent -= reply.offered.get(url) ?? 0;
      reply.offered.delete(url);
    }
    const stopped = (): WebReadResult => ({
      status: "blocked",
      url,
      route: "read-budget",
      text: `[Stopped reading: this reply has read ${kTokens(reply.spent)} tokens of web pages. Answer from what you have and say how far you got; the user can ask you to keep reading.]`,
      tried: [`read budget: ${kTokens(stop)} tokens of web text per reply, used up`],
    });
    if (reply.spent + reply.held >= stop) return json(res, 200, stopped());
    let read: Awaited<ReturnType<WebReader["read"]>>;
    if (remember) {
      // A borrowed reader's answer reaches the bot from here, counted like any read.
      const route = typeof remember.route === "string" && REMEMBER_ROUTE.test(remember.route) ? remember.route : "reader";
      read = reader.remember(url, route, remember.text as string, typeof remember.first === "string" ? remember.first : undefined);
    } else {
      const hold = Math.min(stop - reply.spent - reply.held, PART_TOKENS);
      reply.held += hold;
      try {
        read = await reader.read(url, { ownToolFailed: body.own_tool_failed === true, callerBotId: source.botId, guest: noReader || body.no_reader === true });
      } finally {
        reply.held -= hold;
      }
    }
    const { later, ...result } = read;
    const fitted = fitRead(result.text, stop - reply.spent - reply.held - METER_TOKENS, result.url, url);
    if (fitted === null) return json(res, 200, stopped());
    result.text = fitted;
    const before = reply.spent;
    reply.spent += readTokens(result.text);
    if (result.reader) reply.offered.set(result.url, reply.spent - before);
    const warn = !reply.warned && before < READ_WARN_TOKENS && reply.spent >= READ_WARN_TOKENS;
    if (warn || later) {
      reply.warned ||= warn;
      const line = meter(reply.spent, warn);
      reply.spent += readTokens(line);
      result.text += line;
    }
    return json(res, 200, result);
  };
}
