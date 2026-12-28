const WEB_TLDS = new Set("com net org io co kr dev app me so gg tv xyz us uk jp edu gov info biz".split(" "));
const WEB_LINK = /https?:\/\/[^\s<>"`]+|(?<![\p{L}\p{N}_@./\\-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+[\p{L}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?(?::\d{1,5})?(?:[/?#][^\s<>"`]+)?/giu;

const HOST_THEN_KOREAN = /^((?:https?:\/\/)?[^/?#]*?(?:\.[a-z]{2,}|:\d{1,5}))\p{sc=Hangul}[^a-z/?#]*(?:[/?#].*)?$/iu;
const PATH_THEN_KOREAN = /^((?:https?:\/\/)?[^/?#]+\/(?:.*[\w-])?)(?:에서|에는|에도|에|으로|을|를|은|는|이|와|의|처럼|같은|같이|이랑|랑|하고|부터|까지|보다|입니다|이에요|예요|인데|이고|이요|요)$/iu;
// 종로3가, 제1과 and 5만 are whole names: these end one only behind a last word with no Korean in it.
const PATH_THEN_NAME_END = /^((?:https?:\/\/)?[^/?#]+\/(?:(?:.*[/?#&=._+-])?[^/?#&=._+\p{sc=Hangul}-]*[\w-])?)(?:가|과|도|로|만)$/iu;

function trimLink(value: string): string {
  // Korean writes its particles right behind a word, also behind an address.
  let text = value.replace(/[.,;:!?']+$/, "").replace(HOST_THEN_KOREAN, "$1").replace(PATH_THEN_KOREAN, "$1").replace(PATH_THEN_NAME_END, "$1");
  const balance: Record<string, number> = { ")": 0, "]": 0, "}": 0 };
  const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  for (const char of text) {
    if (pairs[char]) balance[pairs[char]]++;
    else if (char in balance) balance[char]--;
  }
  while (balance[text.at(-1)!] < 0) {
    balance[text.at(-1)!]++;
    text = text.slice(0, -1);
  }
  return text.replace(/[.,;:!?']+$/, "");
}

export function webLinks(text: string): Array<{ start: number; text: string; href: string }> {
  const links: Array<{ start: number; text: string; href: string }> = [];
  for (const match of text.matchAll(WEB_LINK)) {
    const value = trimLink(match[0]);
    const explicit = /^https?:\/\//i.test(value);
    if (!explicit && /^(?:[\p{L}\p{N}_@-]|\.[\p{L}\p{N}_-])/u.test(text.slice(match.index + match[0].length))) continue;
    const href = explicit ? value : `https://${value}`;
    try {
      const host = new URL(href).hostname;
      if (!explicit && !WEB_TLDS.has(host.split(".").at(-1)!)) continue;
    } catch {
      continue;
    }
    links.push({ start: match.index, text: value, href });
  }
  return links;
}

type MdNode = { type: string; value?: string; url?: string; children?: MdNode[]; position?: { start: { offset?: number }; end: { offset?: number } } };

export function remarkWebLinks() {
  return (tree: MdNode, file: { value?: unknown }) => {
    const source = String(file.value ?? "");
    const walk = (node: MdNode): void => {
      if (!node.children || ["link", "linkReference", "image", "imageReference"].includes(node.type)) return;
      node.children = node.children.flatMap((child) => {
        if (child.type === "link" && child.children?.length === 1) {
          const label = child.children[0];
          const start = child.position?.start.offset;
          const end = child.position?.end.offset;
          if (label.value && child.url?.startsWith("http://www.") && start !== undefined && end !== undefined
            && source.slice(start, end) === label.value && !webLinks(label.value).length) return [label];
        }
        if (child.type !== "text" || !child.value) {
          walk(child);
          return [child];
        }
        const parts: MdNode[] = [];
        let from = 0;
        for (const link of webLinks(child.value)) {
          parts.push({ type: "text", value: child.value.slice(from, link.start) });
          parts.push({ type: "link", url: link.href, children: [{ type: "text", value: link.text }] });
          from = link.start + link.text.length;
        }
        if (!parts.length) return [child];
        parts.push({ type: "text", value: child.value.slice(from) });
        return parts;
      });
    };
    walk(tree);
  };
}
