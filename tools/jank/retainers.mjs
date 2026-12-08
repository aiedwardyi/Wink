// node --max-old-space-size=4096 retainers.mjs <file.heapsnapshot>: detached DOM by class, and the shortest retainer path from the GC roots for a few of each
import { readFileSync } from "node:fs";
const snap = JSON.parse(readFileSync(process.argv[2], "utf8"));
const meta = snap.snapshot.meta;
const NF = meta.node_fields.length, EF = meta.edge_fields.length;
const nType = meta.node_fields.indexOf("type"), nName = meta.node_fields.indexOf("name"), nEdges = meta.node_fields.indexOf("edge_count"), nDet = meta.node_fields.indexOf("detachedness"), nSize = meta.node_fields.indexOf("self_size");
const eType = meta.edge_fields.indexOf("type"), eName = meta.edge_fields.indexOf("name_or_index"), eTo = meta.edge_fields.indexOf("to_node");
const nodeTypes = meta.node_types[nType], edgeTypes = meta.edge_types[eType];
const { nodes, edges, strings } = snap;
const count = nodes.length / NF;
const first = new Uint32Array(count + 1);
for (let i = 0; i < count; i++) first[i + 1] = first[i] + nodes[i * NF + nEdges];
const weak = edgeTypes.indexOf("weak"), shortcut = edgeTypes.indexOf("shortcut");
const usable = (e) => edges[e + eType] !== weak && edges[e + eType] !== shortcut;
const retCount = new Uint32Array(count + 1);
for (let i = 0; i < count; i++) for (let e = first[i] * EF; e < first[i + 1] * EF; e += EF) if (usable(e)) retCount[edges[e + eTo] / NF + 1]++;
for (let i = 0; i < count; i++) retCount[i + 1] += retCount[i];
const retNode = new Uint32Array(retCount[count]), retEdge = new Uint32Array(retCount[count]), fill = retCount.slice();
for (let i = 0; i < count; i++) for (let e = first[i] * EF; e < first[i + 1] * EF; e += EF) if (usable(e)) { const t = edges[e + eTo] / NF; retNode[fill[t]] = i; retEdge[fill[t]++] = e; }
const dist = new Int32Array(count).fill(-1);
dist[0] = 0;
let queue = [0];
while (queue.length) { const next = []; for (const i of queue) for (let e = first[i] * EF; e < first[i + 1] * EF; e += EF) { if (!usable(e)) continue; const t = edges[e + eTo] / NF; if (dist[t] < 0) { dist[t] = dist[i] + 1; next.push(t); } } queue = next; }
const name = (i) => strings[nodes[i * NF + nName]];
const type = (i) => nodeTypes[nodes[i * NF + nType]];
const edgeLabel = (e) => { const t = edgeTypes[edges[e + eType]]; const n = edges[e + eName]; return t === "element" || t === "hidden" ? `[${n}]` : String(strings[n] ?? n); };
const detached = new Map();
for (let i = 0; i < count; i++) if (nDet >= 0 && nodes[i * NF + nDet] === 2) { const k = name(i); const row = detached.get(k) ?? { n: 0, bytes: 0, sample: [] }; row.n++; row.bytes += nodes[i * NF + nSize]; if (row.sample.length < 400 && dist[i] > 0) row.sample.push(i); detached.set(k, row); }
console.log("nodes", count, "| detached by class:", [...detached].sort((a, b) => b[1].n - a[1].n).slice(0, 10).map(([k, v]) => `${v.n} ${k}`).join(" | "));
const paths = new Map();
for (const [k, row] of [...detached].sort((a, b) => b[1].n - a[1].n).slice(0, 4)) {
  for (const start of row.sample.filter((_, n) => n % 40 === 0)) {
    const hops = [];
    let i = start;
    for (let step = 0; step < 50000 && dist[i] > 0; step++) {
      let best = -1, bestEdge = -1;
      for (let r = retCount[i]; r < retCount[i + 1]; r++) { const p = retNode[r]; if (dist[p] >= 0 && (best < 0 || dist[p] < dist[best])) { best = p; bestEdge = retEdge[r]; } }
      if (best < 0) break;
      hops.push(`${type(best)}:${String(name(best)).slice(0, 50)} -${edgeLabel(bestEdge)}->`);
      i = best;
    }
    const top = hops.reverse();
    const firstDom = top.findIndex((h) => h.startsWith("native:<"));
    const key = top.slice(0, firstDom < 0 ? 16 : firstDom + 1).map((h) => h.slice(0, 90)).join(" ") + ` ... (${top.length} hops) ${k}`;
    paths.set(key, (paths.get(key) ?? 0) + 1);
  }
}
for (const [k, v] of [...paths].sort((a, b) => b[1] - a[1]).slice(0, 8)) console.log(`\n${v}x ${k}`);

// what the errors that pin rows say
for (let i = 0; i < count; i++) {
  if (!/^(TypeError|Error|RangeError)$/.test(name(i)) || type(i) !== "object") continue;
  let message = "";
  for (let e = first[i] * EF; e < first[i + 1] * EF; e += EF) if (edgeLabel(e) === "message") message = String(name(edges[e + eTo] / NF)).slice(0, 160);
  console.log("error object:", name(i), JSON.stringify(message), "dist", dist[i]);
}
