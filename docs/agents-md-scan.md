# AGENTS.md in the wild: scanning the top 100 GitHub repositories

**Date:** 2026-12-31 · **Tool:** drift-linter (this repo, unreleased
structural rules included) · **Reproduce:**
`npm run build && node scripts/scan-agents.mjs --limit 100 --out scan.json`
(requires an authenticated `gh` CLI; read-only API use, ~5 minutes)

## Headline numbers

| Measure | Result |
|---|---:|
| Repositories scanned (top 100 by stars) | 100 |
| …with at least one `AGENTS.md` | **54 (54%)** |
| AGENTS.md files total (root + nested) | 271 |
| Repos with nested AGENTS.md | 25 of 54 |
| Rule files linted (all formats) | 436 |
| Median root AGENTS.md | 6387 bytes |
| p90 root AGENTS.md | 21215 bytes |
| Repos whose AGENTS.md **chain** exceeds Codex's default 32 KiB budget | **5** |
| Repos with a single AGENTS.md over 32 KiB | 3 |
| Repos whose root AGENTS.md exceeds ~4,000 estimated tokens | 9 |
| Repos with zero diagnostics | 22 of 54 linted |
| Repos with at least one **error** (dead link / missing script) | 4 |
| Shadowed AGENTS.md (sibling `AGENTS.override.md`) | 0 |

## Diagnostics by rule (306 total, 8 errors)

| Rule | Count | Reading |
|---|---:|---|
| `missing-path` (warn) | 249 | Referenced path exists nowhere in the tree. **Not all of these are drift** — examples, hypothetical files and generated outputs land here too, which is exactly why it is warn-only. |
| `token-budget` (warn) | 25 | Rule file over ~4,000 estimated tokens, paid every turn. |
| `duplicate-instructions` (warn) | 10 | Nested files verbatim-copying ancestor lines. |
| `oversized-instructions` (warn) | 9 | Chain crossings of the 32 KiB budget (one per branch). |
| `missing-script` (**error**) | 7 | Referenced npm/pnpm/yarn/bun script not defined in the relevant package.json. |
| `conflicting-directive` (warn) | 5 | Nested vs ancestor package-manager / polarity contradictions. |
| `dead-link` (**error**) | 1 | Markdown link target does not exist. |
| `shadowed-rule-file` (warn) | 0 | Nobody in the sample shadows their own AGENTS.md. Yet. |

## The 32 KiB club

Codex loads project instructions under one shared byte budget
(`project_doc_max_bytes`, 32 KiB by default), root first — so the
deepest, most specific file is the one truncated or dropped. Five of
the 54 AGENTS.md repos have a root→nested chain over that budget:

| Repo | Max chain (bytes) | Largest single AGENTS.md | AGENTS.md files |
|---|---:|---:|---:|
| microsoft/vscode | 328,996 | 309,510 (`src/vs/platform/agentHost/AGENTS.md`) | 9 |
| Significant-Gravitas/AutoGPT | 108,007 | 60,535 | 10 |
| anomalyco/opencode | 42,583 | 21,368 | 18 |
| deepseek-ai/deepseek-harness | 40,816 | 18,676 | 32 |
| vercel/next.js | 40,299 | 33,882 | 11 |

Note the shape: only 3 repos have a single file over 32 KiB, but 5
chains cross it — the budget is spent by accumulation, which is why
per-file size checks alone miss it. (Teams may have raised
`project_doc_max_bytes`; the scan measures against the default.)

## A verified error, not a heuristic

`pbakaus/impeccable`'s AGENTS.md tells agents to run
`bun run test:rust-changed`, `bun run fetch:engine` and
`bun run test:live-e2e`; none of the three is defined in its
`package.json` scripts (checked by hand against the live files on
2026-12-31). That is the failure mode drift-linter exists for: the
agent follows the map, the command does not exist, the turn is wasted.

## Method and caveats (read before quoting)

- **Sample:** the top 100 GitHub repositories by stars on 2026-12-31.
  This is a popularity sample, not a representative one — it over-weights
  awesome-lists and AI projects, and under-weights ordinary product code.
- **Skeleton scan:** for each repo, the recursive git tree was fetched
  via the GitHub API; rule-file and `package.json` contents (shallowest
  160) were fetched, and a sparse skeleton materialised containing those
  contents plus empty files for tree paths that could satisfy a
  referenced path. No code was executed; no other file contents were
  fetched. Path/script existence is therefore checked against the real
  tree at scan time.
- **Truncated trees:** GitHub truncated the recursive tree for
  `openclaw/openclaw` and `torvalds/linux`; their path checks may
  over-report `missing-path`. Both are included in the totals above.
- **`missing-path` is not adjudicated:** warnings were not manually
  classified into true drift vs examples/hypotheticals/generated files,
  so do not quote "249 broken paths" — quote the error count (8)
  and the structural counts, which are arithmetic.
- **Token counts are estimates** (CJK ≈ 1 token/char, else ~4
  chars/token), not tokenizer output.
- Repos move fast; every number here is a 2026-12-31 snapshot. The scan
  script is in this repo so anyone can re-run it.

## Appendix: per-repo results (repos with AGENTS.md)

| Repo | Stars | AGENTS.md | Max chain bytes | Diagnostics | Errors |
|---|---:|---:|---:|---:|---:|
| morluto/rea | 517445 | 2 | 20436 | 6 | 0 |
| openclaw/openclaw | 397163 | 32 | 23908 | 11 | 0 |
| mattpocock/skills | 362650 | 1 | 4206 | 0 | 0 |
| obra/superpowers | 346242 | 1 | 9971 | 2 | 0 |
| vinta/awesome-python | 343716 | 1 | 2568 | 0 | 0 |
| affaan-m/ECC | 332337 | 7 | 26556 | 15 | 0 |
| deepseek-ai/deepseek-harness | 303077 | 32 | 40816 | 22 | 0 |
| NousResearch/hermes-agent | 278341 | 17 | 30565 | 30 | 0 |
| torvalds/linux | 258482 | 1 | 6 | 0 | 0 |
| anomalyco/opencode | 238080 | 18 | 42583 | 18 | 0 |
| TheAlgorithms/Python | 227059 | 1 | 2902 | 1 | 0 |
| stablyai/orca | 226590 | 7 | 13841 | 0 | 0 |
| firecrawl/firecrawl | 226588 | 1 | 1480 | 0 | 0 |
| DietrichGebert/ponytail | 222786 | 1 | 2721 | 0 | 0 |
| n8n-io/n8n | 216091 | 29 | 20257 | 3 | 1 |
| avelino/awesome-go | 203003 | 1 | 5743 | 8 | 0 |
| tensorflow/tensorflow | 200461 | 3 | 22791 | 1 | 0 |
| microsoft/vscode | 194887 | 9 | 328996 | 31 | 0 |
| ultraworkers/claw-code | 194024 | 9 | 13734 | 4 | 0 |
| ollama/ollama | 192002 | 2 | 1818 | 0 | 0 |
| ohmyzsh/ohmyzsh | 191849 | 1 | 1504 | 0 | 0 |
| Significant-Gravitas/AutoGPT | 188837 | 10 | 108007 | 34 | 1 |
| flutter/flutter | 181937 | 2 | 6462 | 3 | 0 |
| f/prompts.chat | 181859 | 1 | 9285 | 0 | 0 |
| nextlevelbuilder/ui-ux-pro-max-skill | 176788 | 1 | 4871 | 2 | 0 |
| twbs/bootstrap | 175700 | 1 | 8042 | 2 | 0 |
| huggingface/transformers | 170542 | 1 | 7189 | 0 | 0 |
| clash-verge-rev/clash-verge-rev | 169199 | 7 | 8331 | 0 | 0 |
| Graphify-Labs/graphify | 167250 | 1 | 563 | 2 | 0 |
| langgenius/dify | 164015 | 12 | 19445 | 2 | 0 |
| Snailclimb/JavaGuide | 160096 | 1 | 6387 | 0 | 0 |
| github/spec-kit | 157692 | 1 | 3976 | 0 | 0 |
| langflow-ai/langflow | 157609 | 1 | 13866 | 2 | 0 |
| Comfy-Org/ComfyUI | 154024 | 1 | 25682 | 1 | 0 |
| harry0703/MoneyPrinterTurbo | 151543 | 1 | 2198 | 0 | 0 |
| langchain-ai/langchain | 151381 | 1 | 21087 | 1 | 0 |
| Shubhamsaboo/awesome-llm-apps | 150112 | 1 | 2950 | 2 | 0 |
| ripienaar/free-for-dev | 146739 | 1 | 392 | 0 | 0 |
| garrytan/gstack | 146609 | 1 | 4306 | 0 | 0 |
| yangshun/tech-interview-handbook | 144255 | 1 | 4153 | 0 | 0 |
| vercel/next.js | 144197 | 11 | 40299 | 12 | 0 |
| microsoft/PowerToys | 143314 | 1 | 8700 | 18 | 0 |
| ggml-org/llama.cpp | 141362 | 5 | 23679 | 2 | 0 |
| openai/codex | 140766 | 5 | 4602 | 3 | 0 |
| rustdesk/rustdesk | 138764 | 1 | 23418 | 9 | 0 |
| golang/go | 138757 | 2 | 4831 | 1 | 0 |
| debpalash/VoiceStudio | 138455 | 1 | 11654 | 4 | 0 |
| excalidraw/excalidraw | 138371 | 1 | 2191 | 0 | 0 |
| pbakaus/impeccable | 134189 | 1 | 21307 | 46 | 3 |
| shadcn-ui/ui | 132094 | 3 | 678 | 0 | 0 |
| earendil-works/pi | 130767 | 1 | 19305 | 0 | 0 |
| JuliusBrussee/caveman | 129648 | 13 | 29521 | 8 | 3 |
| kubernetes/kubernetes | 128059 | 2 | 9774 | 0 | 0 |
| addyosmani/agent-skills | 127616 | 2 | 5658 | 0 | 0 |
