// Test helper only: production code never imports this.
export type IdentityCanary = { address: string; local: string; domain: string };
export type CanaryHit = { part: "address" | "local" | "domain"; where: string };

const token = (length: number) => {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return [...bytes].map((byte) => "bcdfghjkmnpqrstvwxz"[byte % 19]).join("");
};

/** A fresh synthetic identity: random consonant runs, so it never matches a word on screen. */
export function makeIdentityCanary(): IdentityCanary {
  const local = `q${token(11)}`;
  const domain = `x${token(9)}.invalid`;
  return { address: `${local}@${domain}`, local, domain };
}

function describe(element: Element): string {
  const id = element.id ? `#${element.id}` : "";
  return `${element.tagName.toLowerCase()}${id}`;
}

// Node types, not instanceof: a test DOM's document need not be an instance of the global Document.
const DOCUMENT = 9;
const ELEMENT = 1;
const TEXT = 3;

/** Every place the canary's full form, local part or domain shows: text, attributes and form values, hidden or not.
 * `localIn` names elements whose text may show the local part (an email name), never the address or domain. */
export function scanForCanary(canary: IdentityCanary, root: ParentNode = document, { localIn }: { localIn?: string } = {}): CanaryHit[] {
  const hits: CanaryHit[] = [];
  const parts = [["address", canary.address], ["local", canary.local], ["domain", canary.domain]] as const;
  const check = (value: string | null | undefined, where: string, allowLocal = false) => {
    if (!value) return;
    const lower = value.toLowerCase();
    for (const [part, needle] of parts) if (!(allowLocal && part === "local") && lower.includes(needle.toLowerCase())) hits.push({ part, where });
  };
  const isDocument = (root as Node).nodeType === DOCUMENT;
  const body = isDocument ? (root as Document).body : root as Node;
  let free = "";
  let allowed = "";
  const walk = (node: Node, inAllowed: boolean) => {
    if (node.nodeType === TEXT) {
      if (inAllowed) allowed += node.nodeValue ?? "";
      else free += node.nodeValue ?? "";
      return;
    }
    const here = inAllowed || (localIn !== undefined && node.nodeType === ELEMENT && (node as Element).matches(localIn));
    for (const child of node.childNodes) walk(child, here);
  };
  if (body) walk(body, false);
  check(free, "text");
  check(allowed, "email name", true);
  if (isDocument) check((root as Document).title, "title");
  const elements = (root as Element).querySelectorAll?.("*") ?? [];
  for (const element of [...((root as Node).nodeType === ELEMENT ? [root as Element] : []), ...elements]) {
    for (const attribute of element.attributes) check(attribute.value, `${describe(element)}[${attribute.name}]`);
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) check(element.value, `${describe(element)}.value`);
    if (element instanceof HTMLSelectElement) for (const option of element.options) check(option.value, `${describe(element)} option`);
  }
  return hits;
}
