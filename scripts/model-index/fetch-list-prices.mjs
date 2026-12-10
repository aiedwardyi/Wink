// Refreshes shared/model-index-sources/list-prices.json from the five vendor pricing pages. Usage: node scripts/model-index/fetch-list-prices.mjs
import { pathToFileURL } from "node:url";
import { get, pageText, readModels, readSnapshot, saveRaw, sortRows, sourceIds, Unverifiable, writeSnapshot } from "./lib.mjs";

const PAGES = {
  anthropic: "https://platform.claude.com/docs/en/about-claude/pricing",
  google: "https://ai.google.dev/gemini-api/docs/pricing",
  meta: "https://dev.meta.ai/docs/pricing-rate-limits",
  openai: "https://developers.openai.com/api/docs/pricing",
  xai: "https://docs.x.ai/developers/pricing",
};

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function isoDate(text) {
  const m = text.match(/^([A-Z][a-z]+) (\d{1,2}), (\d{4})$/);
  const month = m ? MONTHS.indexOf(m[1]) : -1;
  if (month < 0) throw new Unverifiable(`unexpected date ${text}`);
  return `${m[3]}-${String(month + 1).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
}

/** Prices by page name; a name the page does not list is left out. */
export function parseAnthropic(html, names) {
  const text = pageText(html);
  const header = text.indexOf("Name Input Output 5m writes 1h writes Hits and refreshes");
  if (header < 0) throw new Unverifiable("Anthropic pricing table header not found");
  const table = text.slice(header);
  const prices = {};
  for (const name of names) {
    const start = table.search(new RegExp(`\\n\\s*${escape(name)}(?![\\w.])`));
    if (start < 0) continue;
    const rest = table.slice(start + 1);
    const end = rest.slice(name.length).search(/\n\s*(?:Claude [A-Z]|Additional models)/);
    const segment = end < 0 ? rest.slice(0, 1500) : rest.slice(0, name.length + end);
    const amounts = [...segment.matchAll(/\$([\d.]+) \/ MTok(?: for prompts (up to|over) ([\d,]+) tokens)?/g)].map((m) => ({ value: Number(m[1]), tier: m[2], tokens: m[3] }));
    const tiered = amounts.length === 10 && amounts[0].tier === "up to" && amounts[5].tier === "over" && amounts[0].tokens === amounts[5].tokens;
    if (!(amounts.length === 5 && !amounts.some((a) => a.tier)) && !tiered) throw new Unverifiable(`Anthropic ${name}: unexpected price cells`);
    const v = amounts.map((a) => a.value);
    prices[name] = {
      input: v[0],
      cachedInput: v[4],
      output: v[1],
      ...(tiered && { upToTokens: Number(amounts[0].tokens.replace(/,/g, "")), above: { input: v[5], cachedInput: v[9], output: v[6] } }),
    };
  }
  return prices;
}

/** A price like `$0.75 through December 31, 2026. $1.50 starting January 1, 2027.` or a plain `$0.30`. */
function googlePrice(line, what, id) {
  const m = line.match(/^\$([\d.]+)(?: through ([A-Z][a-z]+ \d{1,2}, \d{4})\. \$([\d.]+) starting ([A-Z][a-z]+ \d{1,2}, \d{4})\.)?/);
  if (!m) throw new Unverifiable(`Google ${id}: unexpected ${what} price`);
  if (line.slice(m[0].length).trim() && !(m[2] && m[3] && m[4])) throw new Unverifiable(`Google ${id}: unexpected ${what} price`);
  return { now: Number(m[1]), until: m[2] && isoDate(m[2]), next: m[3] && Number(m[3]), from: m[4] && isoDate(m[4]) };
}

/** Google now serves the table as Markdoc source; this reduces it to the one-cell-per-line page text. */
const flattenMarkdoc = (text) =>
  text
    .replace(/\*\[`([\w.-]+)`\]\([^)]*\)\*/g, "\n$1\n")
    .replace(/\{%\s*tab title="(\w+)"\s*%\}/g, "\n$1\n")
    .replace(/^[ \t]*\* /gm, "")
    .replace(/\.\s*\n\s*(\$[\d.]+ starting)/g, ". $1");

export function parseGoogle(html, names) {
  const text = flattenMarkdoc(pageText(html));
  if (!text.includes("Gemini Developer API pricing")) throw new Unverifiable("Google pricing page heading not found");
  const prices = {};
  for (const id of names) {
    const start = text.search(new RegExp(`\\n\\s*${escape(id)}\\s*\\n`));
    if (start < 0) continue;
    const nextModel = text.slice(start + id.length + 2).search(/\n\s*gemini-[\w.-]+\s*\n/);
    const block = text.slice(start, nextModel < 0 ? start + 8000 : start + id.length + 2 + nextModel);
    const standard = block.slice(0, block.search(/\n\s*Batch\s*\n/) < 0 ? undefined : block.search(/\n\s*Batch\s*\n/));
    const line = (label) => standard.match(new RegExp(`\\n\\s*${label}[^\\n]*?\\n\\s*(?:Free of charge|Not available)\\s*\\n\\s*([^\\n]+)`))?.[1].trim();
    const parts = [["Input price", "input"], ["Context caching price", "cached input"], ["Output price", "output"]].map(([label, what]) => {
      const value = line(label);
      if (!value) throw new Unverifiable(`Google ${id}: ${what} price not found`);
      return googlePrice(value, what, id);
    });
    const [input, cached, output] = parts;
    const promo = [input, cached, output].filter((p) => p.until);
    if (promo.length !== 0 && (promo.length !== 3 || new Set(promo.map((p) => `${p.until} ${p.from}`)).size !== 1)) {
      throw new Unverifiable(`Google ${id}: promo dates disagree across prices`);
    }
    prices[id] = {
      input: input.now,
      cachedInput: cached.now,
      output: output.now,
      ...(promo.length && { until: input.until, next: { from: input.from, input: input.next, cachedInput: cached.next, output: output.next } }),
    };
  }
  return prices;
}

export function parseMeta(html, names) {
  const text = pageText(html);
  const prices = {};
  // A tier ends at the next Models:/Model: line, so a broken tier cannot take the next tier's prices.
  const cell = String.raw`(?:\$[\d.]+|Not available)`;
  const tiers = [...text.matchAll(new RegExp(
    `Models?:([^\\n]*)\\n(?:(?!Models?:)[\\s\\S]){0,700}?` +
    `Usage (Standard|Contributor) mode \\(per 1M tokens\\) (?!\\2)(Standard|Contributor) mode \\(per 1M tokens\\)\\s+` +
    `Cached input (${cell}) (${cell})\\s+Input (${cell}) (${cell})\\s+Output (${cell}) (${cell})`, "g"))];
  if (tiers.length === 0) throw new Unverifiable("Meta pricing tiers not found");
  const byContext = [...text.matchAll(new RegExp(
    `Models?:([^\\n]*)\\n(?:(?!Models?:)[\\s\\S]){0,1200}?` +
    `Usage Up to (\\d+)K input tokens \\(per 1M tokens\\) Over \\2K input tokens \\(per 1M tokens\\)\\s+` +
    `Cached input (${cell}) (${cell})\\s+Input (${cell}) (${cell})\\s+Output (${cell}) (${cell})`, "g"))];
  const listed = [...text.matchAll(/Models?:([^\n]*)/g)].map((m) => m[1]);
  // A Models line can name two models whose rates differ; a model's own "( id ) rates:" table wins over the tier.
  const ownRates = (id) => text.match(new RegExp(`\\(\\s*${escape(id)}\\s*\\) rates:\\s+Usage Standard mode \\(per 1M tokens\\)\\s+Cached input (${cell})\\s+Input (${cell})\\s+Output (${cell})`));
  const num = (value) => (value === "Not available" ? null : Number(value.slice(1)));
  for (const id of names) {
    const onLine = (line) => new RegExp(`(?<![\\w.-])${escape(id)}(?![\\w-]|\\.\\d)`).test(line);
    const found = tiers.filter((t) => onLine(t[1]));
    const sized = byContext.filter((t) => onLine(t[1]));
    const own = ownRates(id);
    if (own) {
      const [cachedInput, input, output] = own.slice(1).map(num);
      if ([cachedInput, input, output].includes(null)) throw new Unverifiable(`Meta ${id}: row shape changed`);
      prices[id] = { input, cachedInput, output };
      continue;
    }
    if (found.length + sized.length > 1) throw new Unverifiable(`Meta ${id}: listed in more than one tier`);
    if (sized.length) {
      const [, line, k, ...cells] = sized[0];
      const [cachedShort, cachedLong, inputShort, inputLong, outputShort, outputLong] = cells.map(num);
      if (/Contributor mode/.test(line) || cells.includes("Not available")) throw new Unverifiable(`Meta ${id}: row shape changed`);
      prices[id] = { input: inputShort, cachedInput: cachedShort, output: outputShort, upToTokens: Number(k) * 1000, above: { input: inputLong, cachedInput: cachedLong, output: outputLong } };
    } else if (found.length) {
      const tier = found[0];
      // The Models line names each mode's ids ("A in Standard mode; B in
      // Contributor mode"); a line with no markers is Standard only.
      const markStd = tier[1].indexOf("in Standard mode");
      const markContrib = tier[1].indexOf("in Contributor mode");
      const listFor = (mark) => {
        if (mark < 0) return "";
        const semi = tier[1].lastIndexOf(";", mark);
        return tier[1].slice(semi < 0 ? 0 : semi + 1, mark);
      };
      const standardLine = markStd < 0 && markContrib < 0 ? tier[1] : listFor(markStd);
      const contribLine = listFor(markContrib);
      const triple = (cells) => cells.includes(null) ? null : { input: cells[1], cachedInput: cells[0], output: cells[2] };
      const column = (mode) => (tier[2] === mode ? 0 : 1);
      const cells = (col) => triple([num(tier[4 + col]), num(tier[6 + col]), num(tier[8 + col])]);
      const standard = cells(column("Standard"));
      const contributor = cells(column("Contributor"));
      if (onLine(standardLine) && onLine(contribLine)) throw new Unverifiable(`Meta ${id}: listed in both modes`);
      if (onLine(contribLine)) {
        if (!contributor) throw new Unverifiable(`Meta ${id}: row shape changed`);
        prices[id] = contributor;
      } else if (onLine(standardLine)) {
        if (!standard) throw new Unverifiable(`Meta ${id}: row shape changed`);
        prices[id] = standard;
      } else throw new Unverifiable(`Meta ${id}: row shape changed`);
    } else if (listed.some(onLine)) throw new Unverifiable(`Meta ${id}: row shape changed`);
  }
  return prices;
}

export function parseOpenAI(html, names) {
  const props = html.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  const islands = [...props.matchAll(/"tier":\[0,"standard"\],(?!"modelGroup":)[^\n]*?"rows":\[1,(\[\[[\s\S]*?\]\]\])\}"/g)];
  if (islands.length !== 1) throw new Unverifiable(`OpenAI standard price table: ${islands.length} found`);
  const cells = [...islands[0][1].matchAll(/\[1,\[\[0,"([^"]+)"\],\[0,([\d.]+)\],\[0,([\d.]+)\],\[0,(?:[\d.]+|"-")\],\[0,([\d.]+)\]\]\]/g)];
  const priced = new Map(cells.map((m) => [m[1], { input: Number(m[2]), cachedInput: Number(m[3]), output: Number(m[4]) }]));
  if (priced.size === 0) throw new Unverifiable("OpenAI standard price table has no rows in the expected shape");
  const prices = {};
  for (const id of names) {
    if (priced.has(id)) prices[id] = priced.get(id);
    else if (islands[0][1].includes(`"${id}"`)) throw new Unverifiable(`OpenAI ${id}: row shape changed`);
  }
  return prices;
}

export function parseXai(html, names) {
  const text = pageText(html);
  if (!/Model Context Short context Long context\s+Input Cached Output Input Cached Output/.test(text)) throw new Unverifiable("xAI pricing table header not found");
  const prices = {};
  for (const id of names) {
    // Captures the short-context columns, the first Input / Cached / Output group.
    const m = text.match(new RegExp(`\\n\\s*${escape(id)} Long context[^\\n]*\\n\\s*[\\w.]+ \\$([\\d.]+) \\$([\\d.]+) \\$([\\d.]+) \\$[\\d.]+ \\$[\\d.]+ \\$[\\d.]+`));
    if (m) prices[id] = { input: Number(m[1]), cachedInput: Number(m[2]), output: Number(m[3]) };
    else if (new RegExp(`\\n\\s*${escape(id)} `).test(text)) throw new Unverifiable(`xAI ${id}: row shape changed`);
  }
  return prices;
}

const PARSERS = { anthropic: parseAnthropic, google: parseGoogle, meta: parseMeta, openai: parseOpenAI, xai: parseXai };

function buildSnapshot({ pages, models, previous }) {
  const ids = sourceIds(models, "list-prices");
  const rows = [];
  for (const [vendor, { html, retrievedAt }] of Object.entries(pages)) {
    const names = Object.keys(ids).filter((name) => models[ids[name]].provider === vendor);
    const prices = PARSERS[vendor](html, names);
    for (const name of names) {
      if (!prices[name]) continue;
      rows.push({ model: ids[name], effort: "all", price: prices[name], source_url: PAGES[vendor], retrieved_at: retrievedAt, kind: "vendor" });
    }
  }
  if (rows.length === 0) throw new Unverifiable("no vendor page lists a Wink model");
  return { snapshot: { ...previous, rows: sortRows(rows, models) }, unmapped: [] };
}

/** @public */
export async function fetchSnapshot() {
  const pages = {};
  for (const [vendor, url] of Object.entries(PAGES)) {
    const { text, retrievedAt } = await get(vendor === "google" ? `${url}?hl=en` : url);
    saveRaw(`list-prices-${vendor}`, text, "html");
    pages[vendor] = { html: text, retrievedAt };
  }
  return buildSnapshot({ pages, models: readModels(), previous: readSnapshot("list-prices") });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { snapshot } = await fetchSnapshot();
    writeSnapshot("list-prices", snapshot);
    console.log(`list-prices: ${snapshot.rows.length} rows`);
  } catch (error) {
    console.error(`list-prices: UNVERIFIABLE - ${error.message}`);
    process.exitCode = 1;
  }
}
