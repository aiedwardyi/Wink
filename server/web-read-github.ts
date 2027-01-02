// GitHub through its public REST API and raw.githubusercontent.com: a repo, issue, PR, file or release list as compact text.
import { capText } from "./web-read-text.ts";

const API = "https://api.github.com/repos/";
const RAW = "https://raw.githubusercontent.com/";
// First path parts that are GitHub's own pages, not an account.
const RESERVED = new Set(["about", "apps", "codespaces", "collections", "customer-stories", "enterprise", "events", "explore", "features", "login", "marketplace", "notifications", "orgs", "pricing", "readme", "resources", "search", "security", "settings", "solutions", "sponsors", "topics", "trending", "users"]);
const OWNER = /^[a-z\d][a-z\d-]{0,38}$/i;
const REPO = /^[\w.-]{1,100}$/;
/** Notes kept from one release, so a repo's README or the next releases still fit in one read. */
const RELEASE_CHARS = 2_000;

export type GithubRoute = { name: string } & (
  | { kind: "repo"; repo: URL; readme: URL; release: URL }
  | { kind: "issue"; issue: URL; comments: URL }
  | { kind: "file"; raw: URL; path: string }
  | { kind: "releases"; releases: URL }
);

/** The API or raw-file reads that answer a github.com repo, issue, PR, file or releases page; null for anything else. */
export function githubRoute(url: URL): GithubRoute | null {
  const host = url.hostname.toLowerCase();
  if (host !== "github.com" && host !== "www.github.com") return null;
  const [owner = "", repo = "", section, ...rest] = url.pathname.split("/").filter(Boolean);
  if (!OWNER.test(owner) || RESERVED.has(owner.toLowerCase()) || !REPO.test(repo) || /^\.+$/.test(repo)) return null;
  const name = `${owner}/${repo}`;
  const api = `${API}${name}`;
  if (!section) return { kind: "repo", name, repo: new URL(api), readme: new URL(`${api}/readme`), release: new URL(`${api}/releases/latest`) };
  if ((section === "issues" || section === "pull") && rest.length === 1 && /^\d{1,9}$/.test(rest[0]!)) {
    return { kind: "issue", name, issue: new URL(`${api}/issues/${rest[0]}`), comments: new URL(`${api}/issues/${rest[0]}/comments?per_page=100`) };
  }
  if (section === "blob" && rest.length >= 2) return { kind: "file", name, raw: new URL(`${RAW}${name}/${rest.join("/")}`), path: rest.join("/") };
  if (section === "releases" && !rest.length) return { kind: "releases", name, releases: new URL(`${api}/releases?per_page=5`) };
  return null;
}

type Json = Record<string, unknown>;
const obj = (value: unknown): Json | null => (value instanceof Object && !Array.isArray(value) ? (value as Json) : null);
const str = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const day = (value: unknown) => str(value).slice(0, 10);
// Markdown bodies keep their line breaks.
const body = (value: unknown) => (typeof value === "string" ? value.replace(/\r\n?/g, "\n").trim() : "");
const login = (user: unknown) => str(obj(user)?.login) || "?";

function releaseText(data: unknown): string {
  const release = obj(data);
  const tag = str(release?.tag_name);
  if (!release || !tag) return "";
  const facts = [day(release.published_at), release.prerelease === true ? "pre-release" : ""].filter(Boolean).join(" · ");
  return [`## ${str(release.name) || tag} (${tag})${facts ? ` · ${facts}` : ""}`, body(release.body)].filter(Boolean).join("\n");
}

/** A repo's facts, its latest release and its README. */
export function githubRepoText(repoData: unknown, readmeData: unknown, releaseData: unknown): string | null {
  const repo = obj(repoData);
  if (!repo || !str(repo.full_name)) return null;
  const stars = num(repo.stargazers_count);
  const facts = [stars === null ? "" : `${stars.toLocaleString("en-US")} stars`, str(repo.language), repo.archived === true ? "archived" : "", day(repo.pushed_at) && `last push ${day(repo.pushed_at)}`].filter(Boolean).join(" · ");
  const head = [`# ${str(repo.full_name)}`, str(repo.description), facts, str(repo.homepage), str(repo.html_url)].filter(Boolean).join("\n");
  const readme = obj(readmeData);
  const readmeText = readme?.encoding === "base64" && typeof readme.content === "string" ? body(Buffer.from(readme.content, "base64").toString("utf8")) : "";
  const release = releaseText(releaseData);
  return [head, release && `Latest release:\n${capText(release, RELEASE_CHARS)}`, readmeText && `README:\n${readmeText}`].filter(Boolean).join("\n\n");
}

/** An issue or PR: title, state, body, then each comment. */
export function githubIssueText(issueData: unknown, commentsData: unknown): string | null {
  const issue = obj(issueData);
  const number = num(issue?.number);
  if (!issue || number === null || !str(issue.title)) return null;
  const pull = obj(issue.pull_request);
  const count = num(issue.comments);
  const labels = Array.isArray(issue.labels) ? issue.labels.map((label) => str(obj(label)?.name)).filter(Boolean) : [];
  const facts = [pull ? "pull request" : "issue", pull?.merged_at ? "merged" : str(issue.state), `by ${login(issue.user)}`, day(issue.created_at), count === null ? "" : `${count} comments`].filter(Boolean).join(" · ");
  const head = [`# ${str(issue.title)} (#${number})`, facts, labels.length ? `Labels: ${labels.join(", ")}` : "", str(issue.html_url), body(issue.body)].filter(Boolean).join("\n");
  const comments = Array.isArray(commentsData) ? commentsData : [];
  const lines = comments.flatMap((raw) => {
    const comment = obj(raw);
    const text = body(comment?.body);
    return comment && text ? [`- ${login(comment.user)} (${day(comment.created_at)}): ${text.replace(/\n/g, "\n  ")}`] : [];
  });
  return lines.length ? `${head}\n\nComments:\n${lines.join("\n")}` : head;
}

/** The newest releases, newest first. */
export function githubReleasesText(name: string, data: unknown): string | null {
  if (!Array.isArray(data)) return null;
  const releases = data.map(releaseText).filter(Boolean).map((text) => capText(text, RELEASE_CHARS));
  if (data.length && !releases.length) return null;
  return [`# ${name} releases`, ...(releases.length ? releases : ["No releases."])].join("\n\n");
}
