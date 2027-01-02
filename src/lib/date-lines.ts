type Point = { line: number; offset?: number };
type MdNode = {
  type: string; value?: string; children?: MdNode[]; ordered?: boolean | null; start?: number | null; spread?: boolean | null; checked?: boolean | null;
  position?: { start: Point; end: Point }; data?: { hProperties: { className?: string; value?: number } };
};

const YEAR = /^(?:19|20)\d\d\.$/;
// no number, and back over the room a list leaves for one: pl-5, or pl-5.5 in the roomy look
const DATE_LINE = "-ml-5 list-none [.space-y-2>&]:-ml-5.5";

/** Markdown reads "2025. 3. 14." as lists inside each other. A year, and every number after the first on a line, become words again. */
export function remarkDateLines() {
  return (tree: MdNode, file: { value?: unknown }) => {
    // the parser drops a leading byte order mark before it counts positions
    const source = String(file.value ?? "").replace(/^\uFEFF/, "");
    const markerOf = (item: MdNode) => /^\d+[.)]/.exec(source.slice(item.position!.start.offset!, item.position!.start.offset! + 10))![0];

    const markerToWords = (item: MdNode) => {
      const marker = markerOf(item);
      const { start } = item.position!;
      let words = item.children![0];
      let gap = "";
      if (words?.type === "paragraph") {
        const first = words.position!.start;
        gap = first.line === start.line ? source.slice(start.offset! + marker.length, first.offset) : "\n";
      } else {
        words = { type: "paragraph", children: [] };
        item.children!.unshift(words);
      }
      const text = words.children![0];
      if (text?.type === "text") text.value = marker + gap + text.value;
      else words.children!.unshift({ type: "text", value: marker + gap });
      words.position = { start, end: words.position?.end ?? start };
      item.checked = null;
    };

    // "12. 22. a": the item starts with a list of one item, on the same line
    const joinRow = (item: MdNode): boolean => {
      const list = item.children![0];
      if (!list?.ordered || list.children!.length !== 1 || list.position!.start.line !== item.position!.start.line) return false;
      const [inner] = list.children!;
      joinRow(inner);
      markerToWords(inner);
      item.children!.splice(0, 1, ...inner.children!);
      item.spread ||= inner.spread;
      return true;
    };

    const walk = (node: MdNode): void => {
      if (node.ordered) {
        let count = node.start ?? 1;
        let afterDate = false;
        for (const item of node.children!) {
          const row = joinRow(item);
          const marker = markerOf(item);
          const date = YEAR.test(marker);
          if (date) {
            markerToWords(item);
            item.data = { hProperties: { className: DATE_LINE } };
          } else if ((row || afterDate) && parseInt(marker, 10) !== count) {
            count = parseInt(marker, 10);
            item.data = { hProperties: { value: count } };
          }
          afterDate = date;
          count += 1;
        }
      }
      node.children?.forEach(walk);
    };
    walk(tree);
  };
}
