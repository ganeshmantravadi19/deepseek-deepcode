# Tools

deepcode is a coding agent first. A session starts with the core tools below plus any plugins you enable. The other built-in tools are grouped into toolsets that the model loads only when a task calls for them, so their definitions are not sent with an ordinary coding request. Preload a group with `DEEPCODE_TOOLSETS`, for example `core,plugins,web`.

Read-only/local tools run automatically; the confirm tools are `edit_file`, `write_file`, `move_code`, `rename_code`, `run_command`, `powershell`, `run_background`, `artifact_create`, `page_check`, `claude_code`, `antigravity`, `train_check`, `cloud_cli`, `kubectl_cli`, `drawio_create`, `mermaid_create`, `document_write`, `document_edit`, `a2a_send_message` (plus plugin tools unless they opt out).

**Core, always on**

| Area | Tools |
|---|---|
| Coding | `read_file`, `list_dir`, `search_files`, `edit_file` (exact unique string replace, keeps line endings and the byte order mark; refuses files that are not UTF-8), `write_file`, `move_code` and `rename_code` (move or rename a top-level function, class, constant or type of a JavaScript or TypeScript module and correct every import; they refuse what they cannot place with certainty, such as CommonJS, JSX or a local variable of the same name) — these file tools are confined to the working directory. `run_command` (streams output, timeout, kill tree on cancel) starts there but is not confined: an approved command runs with your permissions. `run_background` starts a long command that runs on, also after deepcode closes; `background_status` and `/jobs` show it |
| Commands and helpers | `powershell` (scripts of several lines, always asks), `sub_agent` (a second agent that only reads, and returns its answer) |
| Task memory | `task_list` — persistent goal + checklist + request log in `.deepcode/tasks.json` (`show`, `set_goal`, `add`, `update`, `remove`, `clear`); put into the system prompt with a Non-committed work section (tasks in progress/pending/blocked, git status, files changed by deepcode). The section is omitted when the code is fresh (nothing pending, clean tree, no edits) |
| Plugins | `plugin_skill` (read plugin skills on demand) + tools from enabled plugins |

**Common extras, loaded on demand**

| Area | Tools |
|---|---|
| Pages and web apps | `artifact_create` (one page in `artifacts/` that works without the network), `page_check` (opens a file of the project or a server on this computer in the installed browser, uses it and reports what breaks) |
| Other agents | `claude_code`, `antigravity`, see [With Claude Code and Antigravity](other-agents.md) |
| Training language models | `train_check` (graphics card, memory, Python packages, and which way of training fits a model), `train_data` (broken, empty, repeated and contradicting examples, and test requests that are also in the training file), `train_status` (the figures of one or more runs, with warnings). The training itself is a command in the background, which you approve |
| Web | `web_search` (DuckDuckGo HTML/Lite, no key), `web_fetch` (HTML→text, JSON pretty-printed, 40k cap; public addresses only, unless `DEEPCODE_ALLOW_PRIVATE_URLS=1`) |
| Security & review | `code_review`, `security_scan` (secrets redacted, injection sinks, TLS off, weak hashes…), `dep_vuln_scan` (OSV.dev for npm `package.json`/`package-lock.json` + pinned `requirements.txt`), `header_audit` (HTTP security headers + cookie flags) |
| Documents | `document_read` (Word `.docx`/`.doc` → Markdown, Excel `.xlsx`/`.xls` → tables, PDF → text by page; opens locked files with their password; reads scanned pages with Windows' own OCR, or Tesseract + poppler elsewhere; shows PDF form values and comments; says what it could not show or what is damaged; text in PDF columns comes in the order the file draws it), `document_edit` (changes text in `.docx` and cells in `.xlsx` and keeps images, charts, styles and macros), `document_write` (Markdown → Word or PDF; rows → Excel with real numbers, dates and formulas). No npm dependencies. PDFs in scripts beyond Western European are printed by the installed Edge/Chrome/Chromium (`DEEPCODE_BROWSER` sets the path) |
| Data | `data_explore` — exploratory data analysis of CSV, TSV, Excel (`.xlsx`, `.xls`) and JSON tables, computed by code over all rows: types, missing values, duplicates, statistics, outliers, distributions, categories, correlations, links with a `target` column, data-quality warnings |
| UI & diagrams | `ui_guide` (design playbook), `color_tool` (scales, WCAG contrast, nearest accessible colour, semantic palettes), `font_search` (Google Fonts), `icon_search`/`icon_get` (Lucide), `drawio_create` (.drawio XML with layered layout), `mermaid_check`/`mermaid_create` |

<details>
<summary><b>Specialist toolsets, loaded on demand</b>: science, patents, maths and algorithms, compliance, cloud platforms, machine learning</summary>

| Area | Tools |
|---|---|
| Biology | `bio_search` / `bio_fetch` — PubMed, UniProt, RCSB PDB, PubChem, ClinicalTrials.gov |
| Ontology & taxonomy | `ontology_search` / `ontology_fetch` (EMBL-EBI OLS: GO, DOID, HP, MONDO, ChEBI, UBERON, EFO, MeSH…); `taxonomy_search` / `taxonomy_fetch` (NCBI Taxonomy lineage, GBIF) |
| Patents | `patent_search` / `patent_fetch` (Google Patents: hits with dates/assignee/inventor; title, abstract, claims, description) |
| Physics | `physics_search` (arXiv, INSPIRE-HEP, OpenAlex), `physics_constants` (NIST CODATA table) |
| Mathematics | `math_eval` (exact BigInt rationals: `2^100`, `nCr(52,5)`, `sqrt(2)`, trig/log), `oeis_search` |
| Algorithms | `algo_graph` (Dijkstra, topological sort, Kruskal MST, Tarjan SCC, components, BFS, DFS), `algo_string` (Levenshtein+alignment, LCS, KMP, palindrome, anagram, Z), `algo_number` (factorize ≤10^18, Miller-Rabin, sieve, divisors, totient, gcd/lcm/egcd, mod_pow) |
| Compliance | `gxp_guide` (Part 11, Annex 11, ALCOA+, GAMP 5/CSV, validation docs, deviations/CAPA/change control, audits, GCP/GMP/GDP/GVP/GLP), `gxp_rtm` (traceability matrix + gaps); `gdpr_guide`, `hipaa_guide`, `sox_guide` |
| Platforms | `veeva_guide`, `veeva_vql_lint`; `a2a_guide`, `a2a_agent_card`, `a2a_send_message` (JSON-RPC `message/send`); `cloud_guide` (AWS/Azure/GCP cheat-sheets), `cloud_cli` (`aws`/`az`/`gcloud`, no shell, approved); `palantir_guide`, `dataiku_guide`, `terraform_guide`, `pulumi_guide`, `kubernetes_guide`, `kubectl_cli` (approved) |
| ML & deep learning | `ml_metrics` (classification/regression, ROC AUC, log loss, Brier), `ml_split` (seeded, stratified, k-fold), `ml_guide`, `dl_architect` (task recipes), `dl_guide` (transformers, RAG, training, troubleshooting) |

</details>

[Back to the README](../README.md)
