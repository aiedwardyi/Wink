import { fromRoom, isSystemError, searchBoard, type BoardPost } from "./board.ts";

export const FORUM_THREADS = false;
export const FORUM_VOTES = true;

const SKIP = new Set("an and are as at be by can could do for from has how in into is it my of on or that the this to using was what when where which why with would you your".split(" "));
const EXACT = /^(?:[\w-]+(?:\.[\w-]+)+|(?:ts|cs)\d{4,5}|[a-z_]+(?:error|exception)|err_\w+|(?:http|os):\d+|package:.+)$/;
const exact = (word: string) => EXACT.test(word) || word.startsWith("file:") || isSystemError(word);

function words(text: string) {
  const normalized = text.normalize("NFKC").toLowerCase().replaceAll("\\", "/")
    .replace(/\b(?:http(?:\/\d(?:\.\d+)?)?(?: error| status(?: code)?)?|status(?: code)?)[\s:=]+([1-5]\d\d)\b/g, "http:$1")
    .replace(/\b(?:os error|windows error|winerror|createprocessasuserw failed|error)[\s:=]+(\d+)\b/g, "os:$1");
  const out = new Set<string>();
  for (const match of normalized.matchAll(/\b(?:no module named|cannot find (?:module|package))\s+['"`]?((?:[a-z]:\/|\/)?(?:\.{1,2}\/)*@?[\w-]+(?:[./][\w-]+)*)/g)) out.add("package:" + match[1]);
  for (const match of normalized.matchAll(/(?<![\w./-])(?:[a-z]:\/|\/)?(?:[\w.-]+\/)+[\w-]+(?:\.[\w-]+)+/g)) out.add("file:" + match[0]);
  for (const match of normalized.matchAll(/([가-힣]) +(?=([가-힣]))/g)) out.add(match[1] + match[2]);
  for (const word of normalized.match(/(?:http|os):\d+|[가-힣]+|[\w-]+(?:\.[\w-]+)*|[\p{L}\p{N}]+/gu) ?? []) {
    if (word.length < 2 || SKIP.has(word)) continue;
    if (/^[가-힣]+$/.test(word)) {
      const stem = word.replace(/^(.{2,}?)(?:은|는|가|이|을|를|에서|으로|와|과|에|로|도)$/, "$1");
      for (let i = 1; i < stem.length; i++) out.add(stem.slice(i - 1, i + 1));
    } else out.add(word);
  }
  return out;
}

function thread(post: BoardPost, posts: Map<string, BoardPost>) {
  const seen = new Set<string>();
  while (post.parent_id && !seen.has(post.id)) {
    seen.add(post.id);
    const parent = posts.get(post.parent_id);
    if (!parent) break;
    post = parent;
  }
  return post.id;
}

export function reportsSuccess(body: string) {
  // The title and earlier sentences often repeat the original failure.
  for (const line of body.split(/(?<=[.!?。])\s+|\n+/u).reverse()) {
    if (/\b(?:error|failure|issue|problem) (?:is )?(?:no longer (?:occurs|happens|appears)|not (?:happening|occurring) anymore)[.!]?\s*$/i.test(line)) return true;
    if (/\b(?:not|never|failed|failing|fails|unresolved|blocked|stuck|broken|no luck|\w+n['’]t)\b|실패|되지 않|안 됨/i.test(line)) return false;
    if (/\b(?:failure|error|http [45]\d\d|still returns)\b/i.test(line) && !/\b(?:fixed|resolved|solved)\b/i.test(line)) return false;
    if (/\b(?:verified|confirmed|passed|works|worked|fixed|resolved|solved|succeeded|helped|matched)\b|확인했|성공|해결했|통과했/i.test(line)) return true;
  }
  return false;
}

export function forumUpdate(parent: BoardPost, title: string, body: string) {
  if (parent.kind === "handoff" || parent.body === body || parent.fix === body) return false;
  const earlier = words(parent.title);
  const next = words(title);
  const shared = [...next].filter((word) => earlier.has(word));
  if (shared.length < 3 || shared.length * 2 < Math.max(earlier.size, next.size)) return false;
  const before = words(parent.title + "\n" + parent.body);
  const after = words(title + "\n" + body);
  const codes = [...before].filter(exact);
  if (codes.some((word) => !after.has(word)) || [...after].some((word) => exact(word) && !before.has(word))) return false;
  const platforms = ["windows", "linux", "macos", "android", "ios"];
  if (parent.kind === "stuck" || platforms.some((os) => before.has(os))) {
    if (platforms.some((os) => before.has(os) !== after.has(os))) return false;
  }
  const detail = [...words(body)];
  const prior = words(parent.body);
  if (!detail.some((word) => !before.has(word)) || !detail.some((word) => !exact(word) && prior.has(word))) return false;
  if (parent.kind !== "stuck") return true;
  const named = [...earlier].some((word) => word.startsWith("package:") || /\.(?:[cm]?[jt]sx?|py|ps1|cs|rs|go|sql|sh|css|html|json)$/.test(word));
  return parent.status === "open" && parent.title === title && named;
}

export function forumAnswer(post: BoardPost, lookup: (id: string) => BoardPost | undefined) {
  const parent = post.parent_id && lookup(post.parent_id);
  const question = parent && !fromRoom(parent) && (parent.kind === "stuck" || parent.fix && (parent.fix === post.body || parent.fix === post.fix)) ? parent : undefined;
  return { ...post, question };
}

export function forumLine(post: BoardPost & { question?: BoardPost }, number: number, kind: "Sure" | "Maybe" | "Post") {
  const title = (post.question?.title ?? post.title).replace(/\s+/g, " ");
  if (kind === "Maybe") return `Maybe #${number} ${title}`;
  const by = post.author?.name || post.author_bot_id;
  const head = `${kind} #${number} [${post.id}] ${post.title} (${by})`;
  return [head, post.question?.title, post.question?.body, post.body, post.fix && !post.body.includes(post.fix) ? post.fix : ""].filter(Boolean).join("\n");
}

function excluded(post: BoardPost, asked: string[], keys: string[]) {
  const clauses = [post.title, post.body, post.fix].flatMap((text) => text.split(/(?<=[.!?。,])\s+|\n+/u));
  return clauses.some((clause) => {
    const negated = /\b(?:not|never|except|excluding|doesn['’]t|won['’]t)\b|해당하지 않|제외|아님/i.test(clause);
    const only = /\bonly\b|경우에만|전용/i.test(clause);
    if (!negated && !only) return false;
    const scope = words(clause);
    if (negated && (keys.length ? keys.some((key) => scope.has(key)) : asked.every((word) => scope.has(word)))) return true;
    return only && keys.some((key) => key.includes(":") && !scope.has(key) && [...scope].some((word) => word.startsWith(key.split(":")[0] + ":")));
  });
}

export function forumTips(posts: BoardPost[], query: string, botId: string, projectId: string, outcome?: (post: BoardPost) => number) {
  const asked = [...words(query)];
  if (!asked.length) return [];
  const byId = new Map(posts.map((post) => [post.id, post]));
  const answers = new Map<string, BoardPost>();
  for (const post of posts) {
    if (post.kind !== "fix" || !post.parent_id) continue;
    const parent = byId.get(post.parent_id);
    if (parent?.fix && (parent.fix === post.body || parent.fix === post.fix)) answers.set(parent.id, post);
  }
  const direct = byId.get(query);
  const answer = (post: BoardPost) => forumAnswer(post, (id) => byId.get(id));
  if (direct) return [{ post: answer(answers.get(query) ?? direct), kind: "Post" as const }];
  const counts = new Map(asked.map((word) => [word, 0]));
  const shared = (set: Set<string>) => set.size < asked.length
    ? [...set].filter((word) => counts.has(word))
    : asked.filter((word) => set.has(word));
  const rows = posts.map((source) => {
    // A parent can carry a copy of another bot's answer.
    const post = answers.get(source.id) ?? source;
    const fix = answers.has(post.id) ? "" : post.fix;
    const title = words(source.title);
    const problem = words(source.title + "\n" + source.body.split(/\bFix\b[^:\n]{0,20}:/, 1)[0]);
    const all = words([...new Set([source.title, source.body, post.title, post.body, fix])].join("\n"));
    const questions = words(source.questions?.join("\n") ?? "");
    for (const word of shared(all)) counts.set(word, counts.get(word)! + 1);
    return { source, post, title, problem, all, questions };
  });
  const keys = asked.filter(exact);
  const terms = asked.map((word) => {
    const count = counts.get(word)!;
    return { word, weight: 1 + Math.log((rows.length + 1) / (count + 1)), rare: count <= rows.length / 20 };
  });
  const total = terms.reduce((sum, term) => sum + term.weight, 0);
  const hits = (set: Set<string>) => shared(set).length;
  const suffix = (word: string) => word.slice(word.lastIndexOf("."));
  const fallback = searchBoard(posts, { query, projectId, withoutRoom: true, limit: Infinity }, undefined, outcome);
  const order = new Map(fallback.map(({ id }, index) => [id, index]));
  const ranked = rows.flatMap(({ source, post, title, problem, all, questions }) => {
    const missing = keys.filter((word) => !all.has(word) && !questions.has(word));
    if (missing.some((word) => word.includes(":") || isSystemError(word))) return [];
    if (missing.length) {
      const endings = new Set(missing.filter((word) => word.includes(".")).map(suffix));
      if (endings.size && [...all].some((word) => endings.has(suffix(word)))) return [];
    }
    const held = terms.filter(({ word }) => all.has(word) || questions.has(word));

    const rare = held.some(({ word, rare }) => rare && (exact(word) || /[-_]/.test(word)));
    const coverage = held.reduce((sum, term) => sum + term.weight, 0) / total;
    const match = (0.45 * held.length + 0.35 * hits(problem) + 0.2 * hits(title)) / asked.length;
    const single = asked.length === 1 && (hits(title) || keys.length || hits(problem) && /[A-Z]{2}|[-_가-힣]/.test(query));
    const strict = !missing.length && (held.length >= 2 || single || rare) && (coverage >= 0.6 || coverage >= 0.45 && match >= 0.42 && rare && hits(problem));
    const rank = order.get(source.id);
    const topic = held.some(({ word }) => !exact(word) && !/^(?:error|model|file|test|code|index|failed)$/.test(word));
    const diagnostic = held.some(({ word }) => word.startsWith("os:") || /error$/.test(word));
    if (!strict && (rank === undefined && !hits(questions) || !topic && !diagnostic && !/[-_]/.test(query))) return [];
    const solved = Boolean(post.fix || post.kind === "fix" || post.kind === "tip" && reportsSuccess(post.body));
    const named = keys.some((word) => word.includes(":") || isSystemError(word));
    const unresolved = /\b(?:still broken|no solution|did not work|could not find a solution|unresolved)\b|미해결|해결하지 못/i.test(post.fix || post.body);
    const sure = solved && !unresolved && strict && hits(all) === asked.length && !excluded(post, asked, keys) && (named || source.kind === "stuck" && (asked.length > 1 || hits(title) === title.size)
      || asked.length > 1 && (hits(title) === asked.length || rare || held.length >= 3 || post.parent_id !== null));
    const base = strict ? 1 + 0.65 * coverage + 0.35 * match : rank === undefined ? coverage / 8 : 1 / (1 + rank);
    const score = base + Math.max(-0.03, (outcome?.(post) ?? 0) * 0.01);
    return [{ post, score, sure, solved }];
  });
  const seen = new Set<string>();
  const rankedThreads = ranked.sort((a, b) => b.score - a.score || Number(b.solved) - Number(a.solved)
    || Number(b.post.project_id === projectId) - Number(a.post.project_id === projectId)
    || Number(a.post.author_bot_id === botId) - Number(b.post.author_bot_id === botId)
    || b.post.created_at - a.post.created_at || a.post.id.localeCompare(b.post.id)).filter(({ post }) => {
    const root = thread(post, byId);
    if (seen.has(root)) return false;
    seen.add(root);
    return true;
  });
  const certain = rankedThreads.filter((hit) => hit.sure);
  const first = certain.length === 1 ? certain[0] : undefined;
  const results = first ? [first, ...rankedThreads.filter((hit) => hit !== first)] : rankedThreads;
  return results.slice(0, 8).map((hit) => ({ post: answer(hit.post), kind: hit === first ? "Sure" as const : "Maybe" as const }));
}
