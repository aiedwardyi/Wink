# Grok 5, 2026-12-31 UTC

The public refresh found 13 rows on four of eight charts. Both CLI ids share these measurements. No benchmark changed edition. The Legal Research board advanced to December 31 with unchanged scores and costs.

| Source | Low | Medium | High | Max |
| --- | ---: | ---: | ---: | ---: |
| [Intelligence Index 5.1.1](https://artificialanalysis.ai/evaluations/artificial-analysis-intelligence-index) | 47.72 | 56.77 | 59.78 | 59.64 |
| [FrontierCode 2.0](https://artificialanalysis.ai/evaluations/frontiercode-2-0) | 40.88% | 45.16% | 47.83% | 44.75% |
| [Terminal-Bench 4.1](https://artificialanalysis.ai/evaluations/terminalbench-4-1) | 47.98% | 63.64% | 68.18% | 67.68% |

[Vendor list prices](https://docs.x.ai/developers/pricing) per million input, cached input and output tokens are $2 / $0.20 / $6 below 256k tokens and $4 / $0.40 / $12 from 256k. The temporary beta discount is excluded.

No result yet on [Rams Index 0.6.4](https://www.rams.ai/index), [CyberBench 1.1](https://www.vals.ai/benchmarks/cyber), [GDPval-AA 2.1](https://artificialanalysis.ai/evaluations/gdpval-aa) or [Legal Research Bench v2](https://www.vals.ai/benchmarks/legal_research).

# Jennova and Model Index refresh, 2026-12-25 04:45 UTC

Mapped `glimmer-1.5`, the AI that runs on the user's own PC. Its scores are those of the full-size [Muse Glimmer 1.5](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B) it is built on. No bill comes for it, so its run cost is 0, not what the sources say renting it costs.

- [Intelligence Index](https://artificialanalysis.ai/evaluations/artificial-analysis-intelligence-index) 5.1 -> 5.1.1: Jennova has XHigh (30.96). The other 61 rows are the same, 23 with a new score (all up, 0.27 on average, 0.96 at most) and 29 with a new run cost (Grok 4.7 High moved most, $11.31 -> $13.13).
- [Terminal-Bench 4.1](https://artificialanalysis.ai/evaluations/terminalbench-4-1): Jennova has XHigh (34.85%). The other 93 rows are the same, 13 with a new score (all up, 1.01 at most) and 19 with a new run cost (Grok 4.7 High moved most, $11.36 -> $18.47).
- [FrontierCode 2.0](https://artificialanalysis.ai/evaluations/frontiercode-2-0): Jennova has XHigh (26.22%). No other change.
- [Legal Research Bench v2](https://www.vals.ai/benchmarks/legal_research) (2026-12-22): Jennova has 50.962%. No other change.
- GDPval-AA, Rams Index, CyberBench and list prices: no row for Jennova, no change.
- `node scripts/model-index/refresh.mjs --aa-public` ran against all live sources.

# Model Index refresh, 2026-12-22 15:41 UTC

- [GDPval-AA 2.1](https://artificialanalysis.ai/evaluations/gdpval-aa): the same 67 rows, 65 with a new Elo (about 3 points up on average, 8.9 at most). No model was added or dropped.
- Muse Ember 1.1 now has High and XHigh rows on [Intelligence Index 5.1](https://artificialanalysis.ai/evaluations/artificial-analysis-intelligence-index), [Terminal-Bench 4.1](https://artificialanalysis.ai/evaluations/terminalbench-4-1) and [FrontierCode 2.0](https://artificialanalysis.ai/evaluations/frontiercode-2-0). Its Low and Medium efforts now show the High score, not the Max score.
- Rams Index, Legal Research Bench, CyberBench and list prices: no change.
- `node scripts/model-index/refresh.mjs --aa-public` ran against all live sources.

# Claude Opus 5.6 and Claude Sonnet 5.6, 2026-12-22

Mapped `claude-opus-5-6` and `claude-sonnet-5-6`. Each model has 22 new rows across six of eight charts. Removed Opus 5.5 and Sonnet 5.5 from current and archived snapshots.

- [Intelligence Index 5.1](https://artificialanalysis.ai/evaluations/artificial-analysis-intelligence-index), [Terminal-Bench 4.1](https://artificialanalysis.ai/evaluations/terminalbench-4-1), [FrontierCode 2.0](https://artificialanalysis.ai/evaluations/frontiercode-2-0) and [GDPval-AA 2.1](https://artificialanalysis.ai/evaluations/gdpval-aa) each publish scores and run costs at Low, Medium, High, XHigh and Max. The picker has exact Intelligence and Coding measurements at every effort.
- [Vals Legal Research Bench v2](https://www.vals.ai/benchmarks/legal_research) (2026-12-21) lists Opus at 58.654% ($4.063411 per test) and Sonnet at 51.923% ($1.444369).
- [Anthropic](https://platform.claude.com/docs/en/about-claude/pricing) lists $4 / $0.20 / $20 for Opus and $2 / $0.10 / $10 for Sonnet per million input / cached input / output tokens.
- [Rams Index 0.6.4](https://www.rams.ai/index/data/models-v0.6.4.json) and [CyberBench 1.1](https://www.vals.ai/benchmarks/cyber) have no rows for either model.

# Gemini Helium and Model Index refresh, 2026-12-19

Read 2026-12-18 UTC. Added Gemini Helium (`gemini-helium`) and refreshed the 17 picker models against the latest published edition of each chart. Coverage moved from 104 of 128 to 108 of 136 model and chart combinations. Five models have results on all eight charts: Claude Opus 5.5, Sonnet 5.5, Haiku 5.5, GPT-6 Luna and Grok 4.7. All 268 scored picker rows have a run cost for the same benchmark and effort.

| Chart and edition | Picker models | Picker rows | Rows with run cost | Picker values added / changed / removed | All mapped values added / changed / removed |
| --- | ---: | ---: | ---: | ---: | ---: |
| [Intelligence Index](https://artificialanalysis.ai/evaluations/artificial-analysis-intelligence-index) 5.0.2 -> 5.1 | 15 -> 14 | 61 -> 59 | 61 -> 59 | 8 / 110 / 12 | 8 / 110 / 45 |
| [Terminal-Bench](https://artificialanalysis.ai/evaluations/terminalbench-4-1) 4.1 | 15 -> 16 | 62 -> 66 | 62 -> 66 | 8 / 5 / 0 | 8 / 5 / 0 |
| [FrontierCode](https://artificialanalysis.ai/evaluations/frontiercode-2-0) 2.0 | 15 -> 16 | 61 -> 65 | 61 -> 65 | 8 / 1 / 0 | 8 / 1 / 0 |
| [Rams Index](https://www.rams.ai/index) 0.6.3 -> 0.6.4 | 12 -> 13 | 12 -> 13 | 12 -> 13 | 4 / 33 / 0 | 4 / 47 / 0 |
| [CyberBench](https://www.vals.ai/benchmarks/cyber) 1.1 | 7 -> 7 | 8 -> 8 | 8 -> 8 | 0 / 0 / 0 | 0 / 0 / 0 |
| [GDPval-AA](https://artificialanalysis.ai/evaluations/gdpval-aa) 2.1 | 11 -> 11 | 42 -> 42 | 42 -> 42 | 0 / 20 / 0 | 0 / 40 / 0 |
| [Legal Research Bench](https://www.vals.ai/benchmarks/legal_research) v2 (2026-12-10 -> 2026-12-17) | 13 -> 15 | 13 -> 15 | 13 -> 15 | 4 / 0 / 0 | 4 / 0 / 0 |
| List prices | 16 -> 16 | 16 -> 16 | - | 3 / 0 / 3 | 3 / 0 / 6 |
| **Total** | **104 -> 108** | **275 -> 284** | **259 -> 268** | **35 / 169 / 15** | **35 / 203 / 51** |

Gemini Helium appears on 5 of 8 charts (4 of 7 score charts plus List prices):
- Intelligence Index v5.1: Low 25.11 ($0.21 per task), Medium 39.92 ($0.91), High 49.81 ($2.28), XHigh 54.76 ($3.80).
- Terminal-Bench 4.1: Low 9.60% ($0.24), Medium 39.39% ($1.30), High 58.08% ($2.44), XHigh 61.62% ($3.85).
- FrontierCode 2.0: Low 9.56% ($0.24), Medium 23.77% ($1.32), High 37.06% ($2.90), XHigh 40.16% ($3.32).
- Vals Legal Research Bench v2 (board 2026-12-17): 62.019% at $1.29 per test.
- [Google list prices](https://ai.google.dev/gemini-api/docs/pricing): $1.50 / $0.075 / $7.50 per million input / cached input / output tokens ($1.1025 blended).

Other chart moves on 2026-12-18 UTC:
- Intelligence Index moved from 5.0.2 to 5.1, updating scores and costs across all 55 retained picker rows (including GPT-6.3 Astra: Low 38.6 / $0.41, Medium 53.7 / $1.20, High 57.6 / $2.39, XHigh 58.9 / $3.37, Max 61.5 / $8.06). AA v5.1 omits Claude Fable 5.1, Muse Spark 1.3 and six comparison models outside the picker (Gemini 4 Argon, Gemini 3.8 Flash, GPT-5.6 Terra, GPT-6 Astra, GPT-6.1 Sol, Grok 4.6).
- Terminal-Bench 4.1 updated Claude Opus 5.5 run costs across all five efforts; FrontierCode 2.0 updated Opus 5.5 Max cost; GDPval-AA 2.1 refreshed Elos for 18 picker rows (38 mapped rows) and GPT-6.1 Terra medium/xhigh costs.
- [Rams Index 0.6.4](https://www.rams.ai/index/data/models-v0.6.4.json) (board 2026-12-12) added GPT-6.3 Astra (79.3 at $0.432 per page, 95% CI 71.7-84.3) and refreshed scores and intervals across 16 existing models.
- [Legal Research Bench v2](https://www.vals.ai/benchmarks/legal_research) (board 2026-12-17) added Gemini Helium and Muse Ember 1.1 (50.0% at $0.042 per test).
- List prices added Gemini Helium. Google no longer lists Gemini 4 Argon on its pricing page, and Meta removed Contributor mode (`muse-spark-1.3-contributor`) from Model API pay-as-you-go pricing.

## Source gaps by chart

- [Intelligence Index 5.1](https://artificialanalysis.ai/api/evaluations/artificial-analysis-intelligence-index/models) omits Claude Fable 5.1, Muse Spark 1.3 and Muse Spark 1.3 Contributor. [Terminal-Bench 4.1](https://artificialanalysis.ai/api/evaluations/terminalbench-4-1/models) and [FrontierCode 2.0](https://artificialanalysis.ai/api/evaluations/frontiercode-2-0/models) omit Muse Spark 1.3 Contributor. Grok 4.7 has Low, High and XHigh; Muse Ember 1.1 has Max; Muse Spark 1.3 has Max on FrontierCode and XHigh/Max on Terminal-Bench.
- [Rams Index 0.6.4](https://www.rams.ai/index/data/models-v0.6.4.json) omits Gemini Helium, Muse Spark 1.3, Muse Spark 1.3 Contributor and Muse Ember 1.1.
- [CyberBench 1.1](https://www.vals.ai/benchmarks/cyber) (board 2026-12-03) omits Claude Fable 5.2, GPT-6.3 Astra, GPT-6.2 Sol, GPT-6.1 Terra, Muse Spark 1.3 Contributor, Muse Ember 1.1 and Gemini 4 Carbon, Neon, Helium and Hydrogen.
- [GDPval-AA 2.1](https://artificialanalysis.ai/api/evaluations/gdpval-aa/models) omits GPT-6.3 Astra, Muse Spark 1.3 Contributor, Muse Ember 1.1, Gemini 4 Neon, Gemini Helium and Gemini 4 Hydrogen.
- [Legal Research v2](https://www.vals.ai/benchmarks/legal_research) omits Claude Fable 5.1 and Muse Spark 1.3 Contributor.
- List prices omit Muse Spark 1.3 Contributor (Meta removed Contributor mode from Model API pay-as-you-go pricing; it remains available only through a Muse Code subscription).

## Costs and verification

`node scripts/model-index/refresh.mjs --aa-public` and `node scripts/model-index/fetch-list-prices.mjs` ran against all live sources on 2026-12-18 UTC. Google switched its Markdoc pricing tables to escaped HTML `<table>` markup and Meta removed the Contributor mode column from its Model API pricing tables; `scripts/model-index/fetch-list-prices.mjs` reads both formats.

# Model Index refresh, 2026-12-12

Read 2026-12-12 UTC. Compared the 16 picker models at `362563e5` with the latest published edition of each chart. Coverage rose from 94 to 104 of 128 model and chart combinations. Five models have results on all eight charts, down from six. They are Claude Opus 5.5, Sonnet 5.5, Haiku 5.5, GPT-6 Luna and Grok 4.7. All 259 scored picker rows have a run cost for the same benchmark and effort.

| Chart and edition | Picker models | Picker rows | Rows with run cost | Picker values added / changed / removed | All mapped values added / changed / removed |
| --- | ---: | ---: | ---: | ---: | ---: |
| [Intelligence Index](https://artificialanalysis.ai/evaluations/artificial-analysis-intelligence-index) 5.0.1 → 5.0.2 | 13 → 15 | 55 → 61 | 55 → 61 | 12 / 52 / 0 | 12 / 79 / 0 |
| [Terminal-Bench](https://artificialanalysis.ai/evaluations/terminalbench-4-1) 4.0 → 4.1 | 13 → 15 | 56 → 62 | 55 → 62 | 13 / 60 / 0 | 22 / 88 / 0 |
| [FrontierCode](https://artificialanalysis.ai/evaluations/frontiercode-2-0) 2.0 | 15 → 15 | 61 → 61 | 0 → 61 | 61 / 15 / 0 | 78 / 15 / 0 |
| [Rams Index](https://www.rams.ai/index) 0.6.1 → 0.6.3 | 7 → 12 | 7 → 12 | 7 → 12 | 20 / 21 / 0 | 20 / 34 / 0 |
| [CyberBench](https://www.vals.ai/benchmarks/cyber) 1.1 | 7 → 7 | 8 → 8 | 8 → 8 | 0 / 0 / 0 | 0 / 0 / 0 |
| [GDPval-AA](https://artificialanalysis.ai/evaluations/gdpval-aa) 2.1 | 10 → 11 | 41 → 42 | 41 → 42 | 2 / 78 / 0 | 3 / 127 / 0 |
| [Legal Research Bench](https://www.vals.ai/benchmarks/legal_research) v1 → v2 | 13 → 13 | 14 → 13 | 14 → 13 | 4 / 22 / 6 | 4 / 30 / 12 |
| List prices | 16 → 16 | 16 → 16 | — | 16 / 3 / 3 | 28 / 6 / 6 |
| **Total** | **94 → 104** | **258 → 275** | **180 → 259** | **128 / 251 / 9** | **167 / 379 / 18** |

A model counts once per chart if it has at least one row. Rows distinguish efforts. Each score, run cost, interval bound, list rate and context limit counts as one numeric value. Totals exclude dates, labels and computed price blends. All mapped values include seven comparison models outside the picker.

GPT-6.3 Astra has Low, Medium, High, XHigh and Max results on all three AA charts that list it. Max scores 64.03 on Intelligence ($6.13 per task), 66.16% on Terminal-Bench ($5.30) and 48.36% on FrontierCode ($7.78). Vals reports 58.173% on Legal Research v2 at $21.64 per test. [Astra list prices](https://developers.openai.com/api/docs/models/gpt-6.3-astra) are $8 / $0.40 / $40 per million input / cached input / output tokens, rising to $16 / $0.80 / $60 above 272,000 input tokens.

## Source gaps by chart

- The [Intelligence](https://artificialanalysis.ai/api/evaluations/artificial-analysis-intelligence-index/models), [Terminal-Bench](https://artificialanalysis.ai/api/evaluations/terminalbench-4-1/models) and [FrontierCode](https://artificialanalysis.ai/api/evaluations/frontiercode-2-0/models) selectors omit Muse Spark 1.3 Contributor. They list Grok 4.7 at Low, High and XHigh, and Muse Ember 1.1 at Max. Muse Spark 1.3 has Max on all three and XHigh on Terminal-Bench. The other picker models have all their selectable efforts.
- [Rams Index 0.6.3](https://www.rams.ai/index/data/models-v0.6.3.json) publishes a default result per model. GPT-6.3 Astra, Muse Spark 1.3, Muse Spark 1.3 Contributor and Muse Ember 1.1 are absent. This edition adds Claude Fable 5.2, GPT-6.2 Sol and all three Gemini 4 models.
- [CyberBench 1.1](https://www.vals.ai/benchmarks/cyber) omits Claude Fable 5.2, GPT-6.3 Astra, GPT-6.2 Sol, GPT-6.1 Terra, Muse Spark 1.3 Contributor, Muse Ember 1.1 and Gemini 4 Carbon, Neon and Hydrogen. Ember-1 is a Fireworks model. Muse Spark 1.3 has XHigh and Max results.
- The [GDPval-AA 2.1 selector](https://artificialanalysis.ai/api/evaluations/gdpval-aa/models) omits GPT-6.3 Astra, Muse Spark 1.3 Contributor, Muse Ember 1.1, Gemini 4 Neon and Gemini 4 Hydrogen. GPT-6.2 Sol has Max only, Gemini 4 Carbon has High only, Grok 4.7 has Low, High and XHigh, and Muse Spark 1.3 has XHigh and Max.
- [Legal Research v2](https://www.vals.ai/benchmarks/legal_research) omits Claude Fable 5.1, Muse Spark 1.3 Contributor and Muse Ember 1.1. The [original Muse Ember](https://www.vals.ai/models/meta_muse-ember) and [Muse Ember 1.1](https://www.vals.ai/models/meta_muse-ember-1-1) have separate pages. Ember 1.1 has only v1. V2 adds GPT-6.3 Astra and Gemini 4 Neon and lists only Max for Muse Spark 1.3. Other Vals results apply across efforts.

## Costs and verification

`node scripts/model-index/refresh.mjs --aa-public` reads the AA charts and their full model selectors. Intelligence uses the reported weighted cost per task. Terminal-Bench, FrontierCode and GDPval-AA divide the evaluation total by the published 66, 132 and 220 tasks respectively. All active rows were checked on December 12. No earlier edition fills a gap. Outside the picker, the Intelligence selector omits the run cost for Gemini 3.8 Flash Low.

[Anthropic](https://platform.claude.com/docs/en/about-claude/pricing), [Google](https://ai.google.dev/gemini-api/docs/pricing), [Meta](https://dev.meta.ai/docs/pricing-rate-limits), [OpenAI](https://developers.openai.com/api/docs/pricing) and [xAI](https://docs.x.ai/developers/pricing) cover all 16 picker models. Prices include the published GPT-6 and Grok context tiers. Grok's higher rate starts at 200,000 tokens. The December 1 rates for Gemini 4 Carbon and Argon now occupy the base fields, so the duplicate scheduled fields were removed.

# Muse Ember 1.1 benchmark fill, 2026-12-10

Read 2026-12-10 UTC. AA lists one Ember 1.1 effort (Max) in its [release comparison](https://artificialanalysis.ai/models/comparisons/muse-ember-1-1-vs-claude-opus-5-5).

- FrontierCode-AA 2.0 adds 29.7% to Coding, at the precision AA prints on the [Ember model page](https://artificialanalysis.ai/models/muse-ember-1-1).
- LMArena WebDev adds 1641.85328975783 from the 2026-12-08 [published dataset row](https://datasets-server.huggingface.co/filter?dataset=lmarena-ai%2Fleaderboard-dataset&config=webdev&split=latest&where=%22model_name%22%20LIKE%20%27Muse%20Ember%201.1%25%27&length=100). WebDev is inactive and the Design chart uses Rams.
- AA publishes Intelligence Index v5.0.2 (41 at $0.0773 per task) and Terminal-Bench 4.1 (54.0%) for Ember on the [model page](https://artificialanalysis.ai/models/muse-ember-1-1). The active charts use v5.0.1 and 4.0, for which no Ember 1.1 values were found. AA lists Terminal-Bench 4.0 among its [legacy evaluations](https://artificialanalysis.ai/methodology/intelligence-benchmarking).
- GDPval-AA v2.1, Rams Index and CyberBench 1.1 publish no matching Ember 1.1 result. CyberBench's Ember-1 is a Fireworks model. [GDPval-AA](https://artificialanalysis.ai/evaluations/gdpval-aa), [Rams Index](https://www.rams.ai/index), [CyberBench](https://www.vals.ai/benchmarks/cyber).

| Benchmark, Max effort | Muse Ember 1.1 | Claude Opus 5.5 | Muse Spark 1.3 |
| --- | ---: | ---: | ---: |
| FrontierCode-AA 2.0 | [29.7%](https://artificialanalysis.ai/models/muse-ember-1-1) | [46.9%](https://artificialanalysis.ai/models/claude-opus-5-5) | [23.1%](https://artificialanalysis.ai/models/muse-spark-1-3) |
| LMArena WebDev | [1641.85](https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset/viewer/webdev/latest) | [1817.02](https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset/viewer/webdev/latest) | [1651.09](https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset/viewer/webdev/latest) |
| Intelligence Index v5.0.2 | [41](https://artificialanalysis.ai/models/muse-ember-1-1) | [59](https://artificialanalysis.ai/models/claude-opus-5-5) | [37](https://artificialanalysis.ai/models/muse-spark-1-3) |
| Terminal-Bench 4.1 | [54.0%](https://artificialanalysis.ai/models/muse-ember-1-1) | [59.1%](https://artificialanalysis.ai/models/claude-opus-5-5) | [33.3%](https://artificialanalysis.ai/models/muse-spark-1-3) |

AA's live FrontierCode 2.0 comparison lists Opus Max with Default Fallback at 46.9%. Its chart row comes from the 2026-11-21 snapshot (46.4359595959596%).

# Muse Ember 1.1, 2026-12-10

Muse Ember 1.1 (`muse-ember-1.1`) replaces Muse Ember 1.0 in the picker and the Model Index. Every Ember 1.0 row was removed (AA FrontierCode, Intelligence Index and Terminal-Bench at xhigh and max, Vals Legal Research, list price). No 1.0 value was carried over to 1.1.

- Mapped: Vals `meta/muse-ember-1-1`, AA `muse-ember-1-1`, list price `muse-ember-1.1`, LMArena "Muse Ember 1.1" (not yet on the board).
- Filled, read 2026-12-10 UTC: [Vals Legal Research](https://www.vals.ai/benchmarks/legal_research) 47.115 at $0.049842 per test (board 2026-12-08), and the [Meta list price](https://dev.meta.ai/docs/pricing-rate-limits) $0.07 input, $0.002 cached, $0.35 output per 1M tokens with no long-context tier. Meta lists 1.1 and 1.0 on one Models line with separate rate tables, so the parser now reads a model's own "( id ) rates:" table first. Meta makes 1.1 free through 2026-12-15; the row carries the rates that apply after.
- Not filled: AA publishes 1.1 pages, but AA is a hand check; Ember 1.1 has no Intelligence, Coding or Agentic row until the next pass. GDPval-AA, Rams and CyberBench list no Ember 1.1.

# Model Index refresh, 2026-11-21

0 published values added, 11 changed, 0 removed, read 2026-11-21 UTC. The GPT-6.2 Astra/Sol swap (#1905) and Gemini 4 Neon (#1976) were already filled; this pass re-read every source and found nothing newer for them. No chart version moved.

- The Vals pages now put a `stderr` field between `latency` and `cost_per_test`, which made both Vals fetchers fail with "no cost per test". The parser reads past it. Re-read boards are dated 2026-11-19 (Legal Research Bench, from 2026-11-16; CyberBench, from 2026-11-05) with no score or cost change.
- AA, from the public model pages (all 22 mapped models, every effort): Intelligence Index 5.0.1, Terminal-Bench 4.0, FrontierCode 2.0 and GDPval-AA 2.1 scores match the snapshots except one value: Claude Fable 5.2 (medium) GDPval-AA 1591.16 became 1591.13.
- Changed costs, Gemini 4 only: Intelligence Index cost for Carbon low/medium/high ($5.22, $4.68, $5.48 became $7.19, $6.59, $7.76) and Argon medium/high ($4.31, $4.97 became $8.63, $9.95); Terminal-Bench cost for the same rows, from the `terminalbench-4-0` cost per task in the same record (Carbon $6.05, $6.24, $7.11 became $8.57, $8.82, $10.05; Argon $6.42, $6.78 became $12.85, $13.56). Argon (high) is back at the $9.95 AA showed before the 2026-11-14 fill. Every other model's cost matched.
- Rams Index (board 2026-10-29), list prices and the Intelligence Index free API were re-read with no change. GPT-5.6 Terra, Claude Fable 5, GPT-6.1 Sol and GPT-6 Astra keep their existing rows.
- Not re-read: the GDPval-AA Cost per Task bars. They render client-side and the heavy-run lock stayed taken for the whole window, so every GDPval cost keeps its 2026-11-14 reading, including Gemini 4 Carbon (high) $2.12. Do this by hand next pass.
- Source gaps, not skipped fills: AA publishes no GDPval-AA score for GPT-6.2 Astra, GPT-6.2 Sol, Muse Ember, Gemini 4 Neon or Gemini 4 Hydrogen (null on their records). The Rams board and the Vals CyberBench board list none of the new models (Vals' `fireworks/ember-1` is a different model from Muse Ember). Vals Legal Research has no Gemini 4 Neon.

Counts use the 19 picker models; Muse Spark 1.3 Contributor carries a list price only. All 19 have at least one Model Index entry. Picker model/chart gaps stay at 30.

| Chart | Missing before | Missing after | Filled | Still missing |
| --- | ---: | ---: | --- | --- |
| Intelligence Index 5.0.1 | 1 | 1 | - | Muse Spark 1.3 Contributor |
| FrontierCode 2.0 | 1 | 1 | - | Muse Spark 1.3 Contributor |
| Terminal-Bench 4.0 | 1 | 1 | - | Muse Spark 1.3 Contributor |
| GDPval-AA 2.1 | 6 | 6 | - | GPT-6.2 Astra, GPT-6.2 Sol, Muse Spark 1.3 Contributor, Muse Ember, Gemini 4 Neon, Gemini 4 Hydrogen |
| Rams Index 0.6.1 | 10 | 10 | - | Claude Fable 5.2, GPT-6.2 Astra, GPT-6.2 Sol, Grok 4.6, Muse Spark 1.3, Muse Spark 1.3 Contributor, Muse Ember, Gemini 4 Carbon, Gemini 4 Neon, Gemini 4 Hydrogen |
| CyberBench 1.1 | 9 | 9 | - | Claude Fable 5.2, GPT-6.2 Astra, GPT-6.2 Sol, GPT-6.1 Terra, Muse Spark 1.3 Contributor, Muse Ember, Gemini 4 Carbon, Gemini 4 Neon, Gemini 4 Hydrogen |
| Legal Research Bench 1 | 2 | 2 | - | Muse Spark 1.3 Contributor, Gemini 4 Neon |
| List prices | 0 | 0 | - | - |
| Total model/chart gaps | 30 | 30 | | |

# Model Index fill, 2026-11-14

61 published values added and 71 changed, read 2026-11-14 UTC. 9 Terminal-Bench costs were removed because AA no longer publishes them. No chart version moved.

- AA retired its `/api/v2/data/llms/models` endpoint on 2026-11-04 (it returns 410 Gone). The weekly run now reads the paginated [free language models API](https://artificialanalysis.ai/api/v2/language/models/free), which gives the Intelligence Index rounded to one decimal. A row whose model page value rounds to the API value keeps the model page value and its cost.
- The free API has no Terminal-Bench field, so Terminal-Bench 4.0 joins GDPval-AA and FrontierCode as a hand check from the public model pages.
- Gemini 4 Hydrogen (low, medium, high, xhigh) and Gemini 4 Carbon (low, medium, high): Intelligence Index 5.0.1 with cost, Terminal-Bench 4.0 with cost and FrontierCode 2.0 from the [public model pages](https://artificialanalysis.ai/models/gemini-4-hydrogen). Carbon (high) GDPval-AA 2.1 is 1732.68 Elo at $2.12, the rendered Cost per Task bar. AA publishes no GDPval-AA score for Hydrogen.
- Gemini 4 Argon gained its medium effort on all four AA charts; its GDPval-AA medium row has no cost because the Cost per Task view does not show it. Argon (high) Intelligence Index cost moved from $9.95 to $4.97 on AA.
- GPT-6.1 Terra gained Terminal-Bench costs at all 5 efforts.
- Changed: 59 GDPval-AA Elos, 11 Terminal-Bench costs (Claude Fable 5.1, Gemini 3.8 Flash, Grok 4.7, Muse Spark 1.3 max) and the Argon cost above. Removed: Terminal-Bench costs for Claude Fable 5 max, Grok 4.6 low/medium/high, Muse Spark 1.3 xhigh and GPT-5.6 Terra low/medium/high/xhigh, because their model pages no longer carry an Intelligence Index cost breakdown.
- GDPval-AA costs come from the Cost per Task view on the [gdpval-aa page](https://artificialanalysis.ai/evaluations/gdpval-aa), which shows one effort per model. Every Wink cost in that view was unchanged. Costs for efforts outside it keep their earlier reading.
- Muse Ember (`muse-ember-1.0`) is mapped, with AA rows at xhigh and max, a [Vals Legal Research](https://www.vals.ai/benchmarks/legal_research) score of 49.038 at $0.056581 per test, and its [Meta list price](https://dev.meta.ai/docs/pricing-rate-limits). Meta prices Ember by input length ($0.10 input, $0.004 cached, $0.50 output per 1M tokens up to 200K input tokens; $0.30, $0.012 and $1.50 above), which the parser now reads. Ember is in the picker and charted on Intelligence, Coding, Agentic, Legal and Cost using these existing rows.
- Rams Index, CyberBench and the other list prices were re-read with no change.

Picker model/chart gaps went from 24 to 17. Counts use the 17 picker models and active charts before Ember joined the picker.

| Chart | Missing before | Missing after | Filled | Still missing |
| --- | ---: | ---: | --- | --- |
| Intelligence Index 5.0.1 | 3 | 1 | Gemini 4 Hydrogen, Gemini 4 Carbon | Muse Spark 1.3 Contributor |
| FrontierCode 2.0 | 3 | 1 | Gemini 4 Hydrogen, Gemini 4 Carbon | Muse Spark 1.3 Contributor |
| Terminal-Bench 4.0 | 3 | 1 | Gemini 4 Hydrogen, Gemini 4 Carbon | Muse Spark 1.3 Contributor |
| GDPval-AA 2.1 | 3 | 2 | Gemini 4 Carbon | Muse Spark 1.3 Contributor, Gemini 4 Hydrogen |
| Rams Index 0.6.1 | 6 | 6 | - | Claude Fable 5.2, Grok 4.6, Muse Spark 1.3, Muse Spark 1.3 Contributor, Gemini 4 Carbon, Gemini 4 Hydrogen |
| CyberBench 1.1 | 5 | 5 | - | Claude Fable 5.2, GPT-6.1 Terra, Muse Spark 1.3 Contributor, Gemini 4 Carbon, Gemini 4 Hydrogen |
| Legal Research Bench 1 | 1 | 1 | - | Muse Spark 1.3 Contributor |
| List prices | 0 | 0 | - | - |
| Total model/chart gaps | 24 | 17 | | |

Rams Index (board 2026-10-29) and CyberBench (board 2026-11-05) have not published a newer board. Gemini 4 Hydrogen now shows on 4 of 7 score charts and Gemini 4 Carbon on 5 of 7.

# Claude Fable 5.2, 2026-11-10

40 published values added for Fable 5.2, read 2026-11-09 UTC. No other value changed.

- AA: Intelligence Index 5.0.1 (with cost), FrontierCode 2.0, Terminal-Bench 4.0 and GDPval-AA 2.1 at low, medium, high, xhigh and max, from the [public model pages](https://artificialanalysis.ai/models/claude-fable-5-2). Terminal-Bench cost is the `terminalbench-4-0` cost per task in the same record. GDPval cost is the rendered Total Cost bar, rounded as AA shows it.
- [Vals Legal Research Bench](https://www.vals.ai/benchmarks/legal_research): 46.154 at $3.956441 per test, board dated 2026-11-09.
- [Anthropic list price](https://platform.claude.com/docs/en/about-claude/pricing): $8 input, $0.20 cache hit, $40 output per 1M tokens.
- Gaps: Rams Index 0.6.1 and CyberBench 1.1 publish no Fable 5.2 score.
- Meta's pricing page swapped its Standard and Contributor columns; the parser reads the header order. Prices did not change.

Claude Fable 5 left the picker but stays charted for comparison. Picker model/chart gaps went from 13 to 12.

| Chart | Missing before | Missing after | Filled | Newly missing |
| --- | ---: | ---: | --- | --- |
| Intelligence Index 5.0.1 | 2 | 1 | - | - |
| FrontierCode 2.0 | 2 | 1 | - | - |
| Terminal-Bench 4.0 | 1 | 1 | - | - |
| GDPval-AA 2.1 | 1 | 1 | - | - |
| Rams Index 0.6.1 | 3 | 4 | - | Claude Fable 5.2 |
| CyberBench 1.1 | 3 | 3 | - | Claude Fable 5.2 (Claude Fable 5 left the picker) |
| Legal Research Bench 1 | 1 | 1 | - | - |
| List prices | 0 | 0 | - | - |
| Total model/chart gaps | 13 | 12 | | |

# Model Index refresh, 2026-11-09

Each chart uses the newest version its source publishes, quoted, and a model the source does not publish stays a gap. 256 values changed and 35 were added. Older versions stay as inactive history, byte-for-byte apart from `active: false`.

- Intelligence Index moved from v4.3.2 to [v5.0.1](https://artificialanalysis.ai/models), with cost per task from the same record. AA no longer publishes v4.3.2.
- FrontierCode moved from 1.1 to [2.0](https://artificialanalysis.ai/evaluations/frontiercode-2-0). Costs were not backfilled. [1.1](https://artificialanalysis.ai/evaluations/frontiercode) is still published alongside it, and Cognition publishes 1.1 at most, so those rows and fills stay in the 1.1 history.
- [GDPval-AA v2.1](https://artificialanalysis.ai/evaluations/gdpval-aa) Elos moved and GPT-6.1 Terra gained four efforts. Costs are the Cost per Task bar totals on the same page, rounded as AA shows them. Claude Haiku 5.5 costs carry AA's refusal estimate footnote.
- Rams Index 0.6.1 republished its scores under the same edition and date. The previous numbers are in `rams-index-2026-11-03.json`.
- Vals moved to 2026-11-05: Opus 5.5 and Sonnet 5.5 costs changed on both boards, scores did not.
- Terminal-Bench 4.0 and list prices were re-read with no change. Google's pricing page is now Markdoc, which the parser reads.

AA numbers come from its public model pages, one per effort. The keyed weekly run now reads the Intelligence Index version from the public page and stops that chart on a mismatch.

| Chart | Missing before | Missing after | Newly missing | Still missing |
| --- | ---: | ---: | --- | --- |
| Intelligence Index 4.3.2 -> 5.0.1 | 1 | 2 | Claude Fable 5 | Claude Fable 5, Muse Spark 1.3 Contributor |
| FrontierCode 1.1 -> 2.0 | 1 | 2 | Claude Fable 5 | Claude Fable 5, Muse Spark 1.3 Contributor |
| Terminal-Bench 4.0 | 1 | 1 | - | Muse Spark 1.3 Contributor |
| GDPval-AA 2.1 | 1 | 1 | - | Muse Spark 1.3 Contributor |
| Rams Index 0.6.1 | 3 | 3 | - | Grok 4.6, Muse Spark 1.3, Muse Spark 1.3 Contributor |
| CyberBench 1.1 | 3 | 3 | - | Claude Fable 5, GPT-6.1 Terra, Muse Spark 1.3 Contributor |
| Legal Research Bench 1 | 1 | 1 | - | Muse Spark 1.3 Contributor |
| List prices | 0 | 0 | - | - |
| Total model/chart gaps | 11 | 13 | | |

Counts use the 15 picker models and active charts only. GPT-6.1 Terra and Sol both show on 6 of 7 score charts. Sol alone shows on 7 of 7; Vals publishes no CyberBench score for Terra.

# Model Index fill, 2026-11-03

Design now uses [Rams Index 0.6.1](https://www.rams.ai/index), published 2026-10-29 and checked 2026-11-03: 12/15 picker models with published generation cost per page and 95% intervals. WebDev's 14/15 snapshot and filled Terra row remain inactive history, byte-for-byte apart from `active: false`. Security stays CyberBench 1.1 at 12/15: no verified 14/15 alternative or compatible missing-model fill was found. See `SEC-DESIGN.coverage.md` beside the card for the wider source audit.

Legal now uses [Vals Legal Research Bench v1](https://www.vals.ai/benchmarks/legal_research), published 2026-10-29 and checked 2026-11-03: 14/15 picker models, with only Contributor untested. Weekly refresh fetches `vals-legal-research.json`. The builder skips snapshots marked `active: false`; `vals-legalbench.json` keeps the LegalBench rows below as history. FrontierCode fills remain active; WebDev fills are retained in inactive history.

15 published values added across 3 charts. No estimated scores. Counts below use the 15 picker models; retired GPT-5.6 Terra was not added.

| Chart | Missing before | Missing after | Values added |
| --- | ---: | ---: | ---: |
| LegalBench 1 | 9 | 8 | 1 |
| FrontierCode 1.1 Main | 4 | 1 | 13 |
| CyberBench 1.1 | 3 | 3 | 0 |
| WebDev | 2 | 1 | 1 |
| GDPval-AA 2.1 | 1 | 1 | 0 |
| Intelligence Index 4.3.2 | 1 | 1 | 0 |
| Terminal-Bench 4.0 | 1 | 1 | 0 |
| List prices | 0 | 0 | 0 |
| Total model/chart gaps | 21 | 16 | 15 |

## Filled values

Efforts and precision match the source. Cognition rows use `new_score` on **Main**, never Extended or the correctness-only score. Harnesses remain on the rows. Costs were not backfilled.

| Chart | Model | Effort | Score | Date | Source |
| --- | --- | --- | ---: | --- | --- |
| FrontierCode 1.1 | Claude Fable 5 | low | 48.01 | checked 2026-11-03 | [Cognition data](https://cognition.com/data/frontiercode-leaderboard/data.json) |
| FrontierCode 1.1 | Claude Fable 5 | medium | 49.82 | checked 2026-11-03 | [Cognition data](https://cognition.com/data/frontiercode-leaderboard/data.json) |
| FrontierCode 1.1 | Claude Fable 5 | high | 52.73 | checked 2026-11-03 | [Cognition data](https://cognition.com/data/frontiercode-leaderboard/data.json) |
| FrontierCode 1.1 | Claude Fable 5 | xhigh | 53.48 | checked 2026-11-03 | [Cognition data](https://cognition.com/data/frontiercode-leaderboard/data.json) |
| FrontierCode 1.1 | Claude Fable 5 | max | 51.57 | checked 2026-11-03 | [Cognition data](https://cognition.com/data/frontiercode-leaderboard/data.json) |
| FrontierCode 1.1 | Grok 4.6 | low | 40.11 | checked 2026-11-03 | [Cognition data](https://cognition.com/data/frontiercode-leaderboard/data.json) |
| FrontierCode 1.1 | Grok 4.6 | medium | 46.06 | checked 2026-11-03 | [Cognition data](https://cognition.com/data/frontiercode-leaderboard/data.json) |
| FrontierCode 1.1 | Grok 4.6 | high | 48.01 | checked 2026-11-03 | [Cognition data](https://cognition.com/data/frontiercode-leaderboard/data.json) |
| FrontierCode 1.1 | GPT-6.1 Terra | low | 36.3365333333333 | checked 2026-11-03 | [AA FrontierCode 1.1](https://artificialanalysis.ai/evaluations/frontiercode) |
| FrontierCode 1.1 | GPT-6.1 Terra | medium | 43.7161666666667 | checked 2026-11-03 | [AA FrontierCode 1.1](https://artificialanalysis.ai/evaluations/frontiercode) |
| FrontierCode 1.1 | GPT-6.1 Terra | high | 37.1596 | checked 2026-11-03 | [AA FrontierCode 1.1](https://artificialanalysis.ai/evaluations/frontiercode) |
| FrontierCode 1.1 | GPT-6.1 Terra | xhigh | 41.3522333333333 | checked 2026-11-03 | [AA FrontierCode 1.1](https://artificialanalysis.ai/evaluations/frontiercode) |
| FrontierCode 1.1 | GPT-6.1 Terra | max | 36.025 | checked 2026-11-03 | [AA FrontierCode 1.1](https://artificialanalysis.ai/evaluations/frontiercode) |
| LegalBench | GPT-6 Astra | all | 87.1 | checked 2026-11-03 | [Z.ai comparison](https://z.ai/blog/glm-legal) |
| WebDev | GPT-6.1 Terra | max | 1672.6547058209349 | checked 2026-11-03 | [LMArena dataset](https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset/viewer/webdev/latest) |

Z.ai's October 12 comparison publishes the LegalBench number in its chart and credits Vals for the evaluation. The row is marked `vendor`, with its own source label. It has no published run cost, so it appears in Ranked. WebDev's source snapshot is dated October 28. Neither source gives a run date; both fills use the checked date.

## Remaining gaps

No matching primary-source score was found for these model/chart pairs. They stay empty. The all-16-model source catalog has one additional gap: retired GPT-5.6 Terra on FrontierCode.

| Chart | Still missing | Checks |
| --- | --- | --- |
| LegalBench | Claude Opus 5.5, Sonnet 5.5, Haiku 5.5, Muse Spark 1.3, GPT-6 Luna, GPT-6.1 Sol, GPT-6.1 Terra, Muse Spark 1.3 Contributor | [Full board](https://www.vals.ai/benchmarks/legal_bench), individual Vals model pages, vendor reports |
| FrontierCode 1.1 | Muse Spark 1.3 Contributor | [AA legacy board](https://artificialanalysis.ai/evaluations/frontiercode), [Cognition board](https://cognition.com/frontiercode), [Meta model documentation](https://dev.meta.ai/docs/models) |
| CyberBench 1.1 | Claude Fable 5, GPT-6.1 Terra, Muse Spark 1.3 Contributor | [Full board](https://www.vals.ai/benchmarks/cyber), [Fable model page](https://www.vals.ai/models/anthropic_claude-fable-5), [Terra model page](https://www.vals.ai/models/openai_gpt-6.1-terra) |
| WebDev | Muse Spark 1.3 Contributor | [LMArena dataset](https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset/viewer/webdev/latest), [Meta model documentation](https://dev.meta.ai/docs/models) |
| GDPval-AA 2.1 | Muse Spark 1.3 Contributor | [AA model records](https://artificialanalysis.ai/models), [Meta model documentation](https://dev.meta.ai/docs/models) |
| Intelligence Index 4.3.2 | Muse Spark 1.3 Contributor | [AA model records](https://artificialanalysis.ai/models), [Meta model documentation](https://dev.meta.ai/docs/models) |
| Terminal-Bench 4.0 | Muse Spark 1.3 Contributor | [AA model records](https://artificialanalysis.ai/models), [Meta model documentation](https://dev.meta.ai/docs/models) |

[Vals' Jev report](https://www.vals.ai/blogs/independent-evaluation-of-jev) measures a 12-subtask LegalBench slice and says it is not representative of the full benchmark. Those numbers were excluded. Legal Research Bench, LegalReasonBench, FrontierCode Extended, FrontierCode 2.0 and Intelligence Index 5.0 were also excluded. Contributor mode was not assigned another endpoint's scores.

## Refresh and dates

- `score_date: { date, kind }` distinguishes `published` from `checked`. Checked dates mean the day the source was read, never a run date or model release date.
- Checked dates show `as of <Mon YYYY>` in English and `<YYYY년 M월> 기준` in Korean. Published dates show the published month.
- `source_label` overrides the snapshot label when a fill comes from another publisher. The benchmark and effort remain unchanged.
- Fetchers preserve filled model/effort rows absent from a later response or newer than that response's published date. A newer real score replaces them. Version changes cannot carry fills into another benchmark variant.
- Historical rows do not hold back the current snapshot's checked date. GDPval and FrontierCode remain manual checks under WEEKLY.md.
