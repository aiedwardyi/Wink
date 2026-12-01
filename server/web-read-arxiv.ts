// arXiv papers: the HTML full text first, then the page the link named, then the other one.
const ID = /^(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})(?:v\d+)?$/i;

export type ArxivKind = "HTML" | "abstract" | "PDF";
export type ArxivRoute = { reads: Array<[ArxivKind, URL]>; pdf: URL };

/** The reads for an arxiv.org/abs or /pdf link; null for anything else. */
export function arxivRoute(url: URL): ArxivRoute | null {
  const host = url.hostname.toLowerCase();
  if (host !== "arxiv.org" && host !== "www.arxiv.org") return null;
  const match = /^\/(abs|pdf)\/(.+?)(?:\.pdf)?\/?$/.exec(url.pathname);
  if (!match || !ID.test(match[2]!)) return null;
  const read = (kind: ArxivKind, path: string): [ArxivKind, URL] => [kind, new URL(`https://arxiv.org/${path}/${match[2]}`)];
  const [html, abs, pdf] = [read("HTML", "html"), read("abstract", "abs"), read("PDF", "pdf")];
  return { reads: match[1] === "pdf" ? [html, pdf, abs] : [html, abs, pdf], pdf: pdf[1] };
}
