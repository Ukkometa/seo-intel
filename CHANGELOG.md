# Changelog

## Unreleased

- **Search Console: more than one Google account.** One sign-in served every project, so properties that belong to a different Google account had to be shared with it one by one. `seo-intel auth google --account <name>` now connects a second, named sign-in beside the default one (stored in its own owner-only file under `~/.seo-intel/tokens/`), and `"gsc": { "account": "<name>" }` in a project's config makes `gsc-fetch`, `gsc-inspect`, `gsc-platform --api`, the scheduled `run` and the MCP tools `fetch_gsc` and `inspect_urls` read that project as the named account. Projects without `gsc.account` behave as before. A named account that is not connected is an error that names the command to connect it, never a fall back to the default account. `seo-intel auth` lists the named accounts, `--account <name> --disconnect` removes one, and the consent screen shows Google's account chooser for a named sign-in so the browser's current login is not connected twice by accident. A named account can bring its own OAuth client (`GOOGLE_CLIENT_ID_<NAME>` and `GOOGLE_CLIENT_SECRET_<NAME>` in `.env`), for when the shared client's app is limited to one Google organisation and refuses outside accounts with "org_internal".

## 1.8.0 (2026-10-02)

### Highlights

Upgrading from npm 1.7.0? Version 1.7.1 was tagged on GitHub but never published to npm, so the 1.7.1 notes (Search Review, the Hermes package) are part of this upgrade too.

- **Search Console, connected.** `seo-intel gsc-fetch` pulls your Search Console data over the API into the local database, day by day, so page decisions no longer wait on a hand-exported CSV. Connect your Google account once with `seo-intel auth`.
- **Google's own index verdict.** `seo-intel gsc-inspect` asks Google whether each page is indexed, and if not, why. Pages Google will not index show up in `list_problems` and in the review.
- **Demand from measured numbers.** `seo-intel demand` finds quick wins (pages on positions 4 to 20 that get fewer clicks than they should) and long-tail searches you get impressions for but no page of yours ranks for. `seo-intel trends` (Solo) adds traffic decay and growth. All of it is arithmetic over your own Search Console rows, not third-party estimates.
- **Backlinks from Bing.** `seo-intel bing-links` fetches inbound links from Bing Webmaster Tools, with the page each one points at and its anchor text. The backlink audit now says which source reported each link.
- **Every finding says where it came from:** a rule, a model or an agent. Only rule findings land in `safe_now`, the list an agent may fix unattended. Model findings go to `needs_input` until a person checks them, and expire after 90 days unless a later run sees them again.
- **`analyze` uses the keys you already set.** It calls Anthropic, OpenAI, Gemini, DeepSeek or a local Ollama model directly, asks one narrow question at a time, and checks every answer before storing it. `--no-model` runs the rule-based parts with no model at all.
- **Google sign-in survives updates.** Tokens moved to `~/.seo-intel/tokens/` with private file permissions, so `npm update` no longer wipes them.
- **MCP: 39 tools, 27 free** (was 34 and 23). New: `fetch_gsc`, `inspect_urls`, `demand_opportunities`, `demand_trends` (Solo) and `fetch_bing_links`.

The sections below describe each change in full.

### The finding contract: provenance and expiry on every finding

`search_review` sorts every own-site finding into four buckets, and `safe_now` is the one that makes a promise: an agent may act on it without asking. Its test was two conditions — an autonomous category (tech, indexability, links, schema) and a fix template — and a `technical_gap` the competitor-analysis model had written satisfied both, because every Ledger insight gets a default fix template. So a model's hypothesis sat in `safe_now` next to a 404 the crawler had actually fetched, and an agent working the list unattended would have "fixed" it. Two more things were missing underneath. Nothing recorded which model, which prompt or which rule had produced a finding, so nothing could be re-run against the same instructions or compared across versions. And nothing retired a model's claim: a rule finding clears when the rule stops firing, but no rule ever re-checks a model's keyword gap, so it lived in the Ledger until someone dismissed it by hand.

Every `insights` row now carries six provenance columns: `source_kind` (`rule` | `model` | `agent`), `model` (the model id, or the agent's name, behind a model or agent finding; NULL for rules), `prompt_version` (the tag of the prompt that produced a model finding), `rule_version` (the tag of the detector behind a rule finding), `confidence` (0..1) and `expires_at` (epoch ms). Rules write confidence `1.0` and no expiry. Models and agents write the confidence they were given — NULL when they gave none, and NULL for anything that is not a number in 0..1 (a percentage, a word), because an unknown stored as unknown is worth more than a clamped number that reads as a measurement — and an expiry 90 days after `last_seen`, moved forward each time the finding is emitted again. `analysis/judgments.js` exports `JUDGMENT_VERSION` (`<date>.<n>`), which `analyze` and `keywords` stamp on the rows a model produced; it is bumped whenever any prompt text there changes, so two runs that disagree can be told apart as the model's doing or ours.

Two statuses join `active`, `done`, `dismissed` and `in_progress`, and the data sets both. `resolved` is a rule finding that a later complete run of the same audit no longer emitted: no longer detected. `expired` is a model or agent finding past `expires_at`, swept on every database open; `getActiveInsights` and `list_problems` also skip a past-expiry row on read, so a stale claim is gone before the sweep has run. Both are reversible by the data alone — a re-emitted fingerprint flips `resolved` or `expired` back to `active` — and neither touches a decision a person made: `done` and `dismissed` are never flipped by a re-emission, and `in_progress` is kept too. Resolution needs a run that can vouch for the whole site, so the Ledger writer takes a `complete` flag and only a complete run resolves the rows of its type it did not emit; an empty complete run resolves everything of the type, because fixing the last issue must close it. `triangulation` and `schema-audit` pass it; `entity-audit` passes it from a `--live` run, and a local run resolves only what it could have detected — the three reachability codes only `--live` can produce (`unreachable_entity_url`, `redirecting_entity_url`, `unidirectional_entity_link`) are left for the next `--live` run rather than marked no longer detected by a run that probed nothing; `aeo` passes it only when robots.txt was actually read for every target domain in that run — a fetch that fails or times out comes back as an "assume open" verdict, which is not a check, so such a run resolves nothing and a critical "crawlers are blocked" row is never marked no longer detected because nobody looked (the CLI shows that domain as `NOT CHECKED` rather than a green `OPEN`, and `run_citability_audit` reports `ai_access_checked` and a `fetched` flag per domain); `geo` and `backlink-audit` pass it only when their 25-row cap did not truncate, since the 26th-worst page is still a gap; `gsc-platform` never does, because a top-30 list is not a detection and dropping out of the top 30 is not resolution. `citability_gap` rows go through the shared writer now instead of the AEO module's own INSERT, so they carry provenance and follow the same re-emission rule.

The type registry (`lib/insight-types.js`) says what each type is by default: `sourceKind` is `model` for the eight LLM synthesis types (`keyword_gap`, `long_tail`, `quick_win`, `new_page`, `content_gap`, `technical_gap`, `positioning`, `keyword_inventor`) and `rule` for the own-site audit types and `site_watch` (a diff between two snapshots is deterministic, paid tier or not); `ruleVersion` is `'1'` for rule types and null otherwise, and an unregistered type falls back to `rule` / `'1'`. A row's own `source_kind` wins over the registry when set — an agent can write a type a model usually produces. Rows written before the columns existed are classified on every open, idempotently, most specific signal first: a `source` beginning `agent` becomes `agent` with the agent's name as `model`; the eight model types become `model`, the model id taken from the `analyses` row when the insight still points at one; everything else becomes `rule` with `rule_version '1'` and confidence `1.0`. No expiry is stamped on legacy model rows: they keep the "lives until re-emitted" semantics they were stored under and gain an expiry the first time a run re-emits them, because stamping `last_seen` + 90 days would have expired most of an upgrading user's Ledger at the first boot.

Every problem from `list_problems` now carries `source {kind, model, prompt_version, rule_version, confidence}`. The crawl-derived collectors (HTTP errors, indexability, index verdicts, orphans, schema gaps, citability scores) write a rule source; insight-derived problems copy the row's columns and fall back to the registry defaults where a column is NULL. `search_review` reads it: `safe_now` now requires an autonomous category AND a fix template AND `source.kind === 'rule'`. A model- or agent-sourced problem in an autonomous category goes to `needs_input` with `Model-sourced finding (<model or agent>): verify before acting.` added to its `decision_basis`, the model named when the row recorded one; a problem with no provenance at all is not treated as rule-sourced, because unknown is not safe. Review items carry `source`, so every renderer of the review — the MCP tool, the dashboard card, `seo-intel review`, the Hermes pane — receives it.

On the MCP surface, `ingest_insight` takes `confidence` (0..1, stored as given; omit it when unknown) and `ttl_days` (default 90), and its result reports `source_kind`, `model`, `confidence` and `expires_at`; the `search_review` and `list_problems` descriptions state the contract, so an agent reading only the tool text knows what `safe_now` promises and what it does not.

`analyses.model` now records the provider and model that answered, as `provider:model` — `anthropic:claude-opus-5`, `ollama:gemma4:26b`, `harness:openclaw`, `gemini-cli:gemini-cli` — or `rules-only` for a run that asked no model anything, rather than the literal `gemini` or whatever `--model` asked for. A text call can fall back from the provider the model name implies to the Agent Harness or the Gemini CLI, and provenance has to name what produced the findings, not what was requested. The `analyze` and `keywords` writers stamp the same string on every model row they write; the rule rows of an analysis (the section below) carry no model at all.

### analyze is assembled, not prompted

`seo-intel analyze` was one prompt. `analysis/prompt-builder.js` packed the whole keyword matrix, every competitor heading and the project context into a single request and asked for seven things back in one JSON document: count the keyword gaps, invent long tails, cluster the content gaps, find quick wins, propose pages, audit the schema, write the positioning. No schema went with the request and nothing checked the answer against one; the caller found the first `{` in the text with a regex and parsed whatever it enclosed. And the same prompt went to whichever model happened to be reachable — the Gemini CLI on PATH or the Agent Harness gateway — and to nothing else: the Anthropic, OpenAI, Gemini and DeepSeek keys the setup wizard collected were pinged once by `setup/validator.js` to say "valid" and never used for an analysis. What went wrong was not any particular model. One call carrying seven tasks does the first few and abbreviates the rest: sixty keywords came back as forty, counts were rounded, and where the data ran thin the answer filled in competitor domains it had never been shown. Every consumer downstream then stored those as findings with the one provenance there was — the model said so — and the finding contract above could only ever stamp them all `model`, because from the outside they were.

The transport now lives in one place, `lib/providers.js`, and it knows the providers the wizard already asks for. Anthropic, OpenAI, Gemini and DeepSeek are called over their own APIs with the key in `.env`, the way `validator.js` always pinged them — raw `fetch`, no SDKs, no new dependencies; Ollama runs a local model; the Agent Harness gateway and the Gemini CLI remain as the text-only paths they were. Which one answers is decided once per run, in a fixed order: `--provider`; then a `--model` whose name points at a provider (`claude-*` is Anthropic, `gpt-*` and the o-series OpenAI, `gemini-*` the API when `GEMINI_API_KEY` is set and the CLI otherwise, `deepseek-*` DeepSeek, and any Ollama tag with a colon Ollama — checked first, so `deepseek-r1:14b` and `gpt-oss:20b` stay local; the bare aliases `claude`, `gpt`, `gemini`, `deepseek`, `ollama`, `harness` mean a provider's default model), because the setup wizard always writes `ANALYSIS_PROVIDER` and a one-off `--model claude` must still ask Claude; then `ANALYSIS_PROVIDER`; then the shape of `ANALYSIS_MODEL`; then the first key present in the order Anthropic, OpenAI, Gemini, DeepSeek, then the Agent Harness when its token is found, then the Gemini CLI when it is installed, and otherwise a config error that names the env vars and `seo-intel setup`. An explicit provider is never rerouted behind your back: `ANALYSIS_PROVIDER=gemini` without a key fails saying `GEMINI_API_KEY is not set` instead of quietly answering from somewhere else, and a model id nothing recognises goes to the Agent Harness when there is one — where the old code always sent a non-Gemini name — and is a config error otherwise, never a guess at a cloud provider.

Each provider is asked for JSON in its own dialect: Anthropic's structured output format, OpenAI's strict `json_schema` response format, Gemini's `responseSchema`, Ollama's `format` (which constrains decoding, and is what makes a local model a viable answerer for a judgment forty items wide), and for DeepSeek, which has a JSON mode but takes no schema, the schema rides in the prompt. `lib/schema-check.js` holds the one schema each judgment declares — an object at the root, every object closed, every property required, enums for closed vocabularies — and translates it into each dialect, stripping the length and count keywords none of the constrained decoders accept and keeping those in a separate `limits` object; every answer is then validated client-side against the original schema and the limits, so nothing lost in translation gets through. An answer that fails is sent back once with the errors and the first 400 characters of what it said; still invalid, the call throws `invalid_json` with the errors attached. A refusal is never retried and never falls back — a safety classifier that declined will decline again; a truncated answer says to raise the token cap or shrink the batch; a 429 and a 5xx are retried once, a 401 names the env var to check, a 400 says to check the model id, and a request that outlives `ANALYSIS_TIMEOUT_MS` (two minutes unless set; `GEMINI_TIMEOUT_MS` and `OPENCLAW_TIMEOUT_MS` still govern the two transports they always did) says which variable to raise. The Agent Harness and the Gemini CLI take no schema parameter, so for them, as for DeepSeek, the schema rides in the prompt. An OpenAI answer withheld by its content filter counts as a refusal. The recorded model is the one named in the response body, so a request an Anthropic fallback answered is credited to the fallback model. Anthropic requests carry the server-side fallback header by default, so a request the named model declines is answered by a fallback model rather than failing; `ANTHROPIC_FALLBACKS=off` keeps every answer on the exact model named. `ANALYSIS_PROVIDER=ollama` with `OLLAMA_ANALYSIS_MODEL` (and `OLLAMA_ANALYSIS_CTX`, 16384 by default) runs the whole analysis with no key at all. `.env.example` documents all of these.

The analysis itself is split by what each part is, in `analysis/run-analysis.js`. **Computed** (`analysis/deterministic.js`): keyword gaps are a set difference over the `keywords` table — a keyword two or more competitors use and the target never does, with `competitor_count` and `covered_by` measured from the crawl; content-gap clusters are competitor H1/H2 headings whose stems the target's headings never use; quick wins and long tails are the `gsc_quick_win` and `gsc_long_tail` rows `demand` already measured from Search Console, re-expressed in the shapes the dashboard and the exports read, with `source: 'gsc'`; technical gaps are the schema types competitors publish and the target lacks, plus the technical audit's own findings. None of that was ever a judgment call, and a model asked to do it alongside the real judgments did it worse than a loop. **Judged** (`analysis/judgments.js`): the intent, difficulty, suggested action and priority of each keyword gap (`keyword_gaps`, forty at a time — a larger batch is refused outright, because a provider silently truncating item forty-one is the failure this replaces); the name, format and why-it-matters of each cluster (`content_gaps`); the positioning (`positioning`). Each judgment is one task with a closed schema, given only the rows that task needs, told four things every time — one task, this data only, no invented domains or URLs, JSON only — and told to copy the keyword or `key_term` character for character, so the labels are merged back onto the measured rows by exact key: `competitor_count` and `covered_by` always come from the crawl, never from the answer; an item whose keyword was not in the batch is an invention and is dropped; a keyword the model skipped is counted as unlabelled rather than stamped with a label it never got. **Generated** (also `judgments.js`): `new_pages`, proposed from the content gaps and long tails and skipped when there are neither, so the model is never asked to propose from nothing; and `long_tails_fallback`, run only when Search Console has measured nothing for the project, every item beginning its notes with `model-invented:` so a reader never mistakes a hypothesis for a measurement. A project with quick wins but no long tails gets an empty long-tails section, not invented ones.

A judgment that fails — a refusal, a timeout, a schema the model could not produce after its one repair — leaves a hole, not a guess. Its section is empty, its status in `pipeline.sections` is `none`, the failure is recorded in `pipeline.failures` with its kind, message and hint, and the run goes on; only when every judgment failed does the run throw, because that means the provider is down or misconfigured and the person should hear the first error rather than get an analyses row with nothing in it. The temptation is to lose nothing by filling the section from what the model did not say, but a section that appears full and is partly invented is worse than one that is visibly empty: the Ledger would stamp the filler with a prompt version and a model that never produced it, the review would treat it as a hypothesis worth a person's time, and nobody could tell it from a real answer.

Every section carries its receipt. `analysis.pipeline` records the pipeline version (`2`; `1` is the mega-prompt), the provider and model, the per-section source (`rule`, `gsc`, `model` or `none`), every judgment's attempts and elapsed time, and the failures; it is stored whole in `analyses.raw`, and `reports/<project>-judgments-<date>.json` holds every judgment's prompts, answer and failure for auditing. `upsertInsightsFromAnalysis` takes the same per-section map, so the Ledger rows say what produced them rather than one provenance for the run: quick wins and long tails from Search Console, technical gaps, and in a rules-only run the keyword gaps and clusters too, are rule findings — confidence `1.0`, `rule_version '1'`, no expiry, resolved when the rule stops firing — while the sections a judgment produced are model findings stamped with `JUDGMENT_VERSION` (`2026-09-26.1`, bumped whenever any prompt text in `judgments.js` changes; it takes over the role `PROMPT_VERSION` had) and the `provider:model` that answered, expiring 90 days after they were last emitted. That `provider:model` is what `analyses.model` records too, taken from the first judgment that answered rather than from what was requested. An empty positioning writes no Ledger row.

`analyze --no-model` runs the computed part alone — keyword gaps with their counts but no intent, clusters with the model's fields null, Search Console quick wins and long tails, technical gaps, no new pages, no positioning — writes `analyses.model = 'rules-only'`, and stamps every row a rule finding, because that is what it is. `seo-intel scan` takes the same path when there is nothing to call (no key, no gateway, no CLI): a scan is the first-touch command, often run before any model is configured, and the computed sections are worth having on their own, so the step degrades to rules-only instead of being skipped. The scheduled `run` does not: an analyses row written without a model would satisfy its freshness check and it would never ask again once the provider came back, so there a provider failure still ends the run non-zero as it always did. `analyze` gains `--provider` and `--no-model`, `keywords` gains `--provider` and `--model`, and `analyze`, `scan`, `blog-draft` and `loop` lose the `gemini` default on `--model`, so the precedence above is the whole story rather than something a default silently outranked. The Agent Harness capability manifest gains an `analyze` capability (Solo, after `crawl`) that runs the same pipeline and relays a provider error's hint in its failure.

`seo-intel keywords` goes through the same layer as the `keyword_inventor` judgment: a closed schema for the clusters, the three keyword types and the funnel stages, validated with the same one repair, so nothing in the command hunts for braces in the text any more; the Ledger rows it writes with `--save` carry the `provider:model` that answered and the judgment's version. The text-only calls that remain — `blog-draft`, `loop` and the scan's enriched export — go through `callTextWithFallback`, which tries the provider the model name implies, then the Agent Harness, then the Gemini CLI, one plain log line per fallback, and returns which one answered so provenance can name it.

### New: gsc-fetch — Search Console straight into the database

`page_contract` decides from measured demand, and until now the only page-level demand it could measure came from a CSV somebody had exported by hand: open Search Console, filter by one page, download, drop the folder under `gsc/<project>-<label>/`, import. So it could reason about the two or three pages anyone had bothered to export and had to answer "no data" for every other page — which is not the same as "no demand", and it had no way to tell the two apart. The tool was starved, and the fix was never going to be more exporting.

`seo-intel gsc-fetch <project>` (MCP: `fetch_gsc`) pulls the rows straight from the Search Analytics API into a new `gsc_daily` table. One pull, grouped by date × page × query, gives the same evidence for every page the property reported, so `page_contract` can decide on any URL without anyone exporting anything. It reads this data first and falls back to CSV imports only when a project has none.

Three grains are stored, each for a reason:

- **page × query, daily** — the last 90 days by default. This is what `page_contract` reads, over 28- and 90-day windows. It is also the bulky one (a busy property produces thousands of rows a day), hence the shorter default.
- **page, daily** and **query, daily** — 16 months by default. Small, and 16 months is the API's own horizon: a month not fetched today is a month lost. Trends over those series are a later feature; the rows are collected now so the history exists when it ships.

Every row carries a real date. A CSV export carries a label — "Last 28 days" — that means a different window every time it is read; API rows say which days they cover, so an evidence window is an actual date range that `page_contract` reports (the library call takes a `windowDays` option, 28 by default), and its property-wide context comes from the same window as the page-level evidence. Fetches are incremental: each run extends what is stored and re-fetches only the last three days, which Google keeps revising after first publishing them, and nothing fresher than three days old is requested at all because it is not final yet. Windows are split at month boundaries and committed one at a time, so a run that dies on a quota error resumes from where it stopped rather than from the beginning. `--dry-run` shows the plan without a single request.

Absence became evidence. A page-filtered export says nothing about a page that was never exported; an API pull covers every page the property reported, so a page with no rows in the window is known to have earned no reportable impressions. `page_contract` now says exactly that — Search Console reports no impressions for this URL between these dates, coverage is complete, so the absence is measured, not missing — asks for no export, and `search_review` carries the same wording into `needs_input`. Under a CSV import the old "no page-filtered export covers this URL" state stands, because there it is true.

The property is matched to `target.domain` from the account's site list — the domain property first, then a URL-prefix property, https before http — or pinned with `gsc.property` in the project config (`--property` on the command). A miss lists the properties the account does have, so the fix is a config line rather than a guess. API failures name their fix: a 401 says reconnect with `seo-intel auth google`, a 403 says check the property's users or enable the Search Console API in the Cloud project behind the OAuth client, a 429 says wait.

The Links report has no API endpoint, so `backlink-import` stays a CSV import; everything the Search Console UI exports as query data is now reachable without the UI.

Free, because it is your own data about your own site. The scheduled `run` command (Solo) fetches after each crawl when the Google account is connected, so `gsc_daily` stays current without a second cron entry; a quota error, a missing property or an expired token is reported on its own line and never sinks the run.

Also from this work: the Search Console transport — endpoints, token precedence, error hints — moved out of `gsc-platform` into `lib/gsc-api.js`, so `gsc-platform --api` reports the same actionable failures.

### New: gsc-inspect — Google's own index verdict, page by page

Everything the crawl says about indexability is an inference. It reads the robots meta, the `X-Robots-Tag` header and the canonical link, and concludes "indexable" — and Google may disagree for reasons no crawl can see: a noindex a CDN adds at the edge, a canonical Google chose for itself, a page it crawled and judged not worth keeping, a soft 404 behind a 200. The Search Review's `working` list drew its green tick from that inference, and a green tick is the most dangerous thing on the review: it stops someone looking. That is why `search_review` already withholds every pass on a stale crawl, and the same reason applies here — a pass that was only ever a guess should not have been a pass at all.

`seo-intel gsc-inspect <project>` (MCP: `inspect_urls`) asks Google instead. The URL Inspection API returns the fact the inference was standing in for, and each answer is stored in a new `gsc_inspections` table: the verdict (`PASS` indexed · `PARTIAL` indexed with issues · `FAIL` an error prevents indexing · `NEUTRAL` excluded), the coverage state in Google's own words ("Crawled - currently not indexed" and its siblings), the robots.txt, indexing and page-fetch states behind it, when Google last crawled the page and as which bot, the canonical Google chose next to the one the page declares, the sitemaps and referring URLs Google knows the page from, the rich-results verdict, and the whole response as JSON for the fields the table does not name.

Google allows 2,000 inspections per property per day, and a 429 means the day is spent, so which URLs get one of those requests is a decision rather than a loop. Candidates are the crawled target pages that answered 200, ordered by impressions over the last 28 days (the `gsc_daily` rows `gsc-fetch` stores), then by presence in the sitemap, then by the crawl's own indexability: a page people are already finding is the one whose index status matters most, and if the quota runs out before the tail, the tail is the least costly place to stop. A run takes 100 by default. A URL inspected within the last 7 days is skipped — Google's verdict moves slowly, and a week-old answer is worth more than a fresh answer for a different URL that would otherwise have none — so repeated runs walk the site instead of re-asking the top of it; `--max-age 0` re-asks. `--url` names exact pages and applies neither rule. URLs outside the property are never sent, because the API answers 400 and charges for it; they are reported as skipped. The run is capped to what today's quota leaves, a 429 stops further requests while every verdict already stored stays, and `--dry-run` lists the selection without a request.

Two findings come out of the stored verdicts, under `indexability` in `list_problems` and `search_review`. **Not indexed** is a `FAIL`, or a `NEUTRAL` on a page the crawl says is indexable; critical when the URL is in the sitemap, because the site asked for indexing and did not get it. Its fix follows the coverage state rather than one template: a noindex the crawl did not see means fetch the page as Googlebot and find the header or edge rule; a robots.txt block means the disallow line; "Discovered - currently not indexed" is a crawl-priority problem fixed with internal links, not content; "Crawled - currently not indexed" is content Google judged thin; a duplicate means deciding which URL is canonical. **Canonical mismatch** is a `PASS` or `PARTIAL` where Google indexed the page under a different URL than the one inspected — the clicks accrue to Google's choice, not yours. A `NEUTRAL` on a page that carries its own noindex is the site's intent, not a problem, and is not reported; nor is a `PASS` under the same canonical, which is the pass the review shows.

That pass is new: on a fresh crawl, `search_review.working` now says "Google has indexed your pages" when it can — and only from these rows, never from the crawl's inference. It stays silent unless at least 5 inspected pages are ones the crawl calls indexable, each of those inspections is no older than 30 days (judged row by row: one fresh inspection does not renew its neighbours), and 90% or more of them return `PASS`; the misses under that line are named one by one on the problems list, so the sentence never hides them.

The scheduled `run` (Solo) inspects 50 URLs after each crawl when the Google account is connected — demand first, skipping the week's — so a 6-hourly cron spends at most 200 of the day's 2,000 and the tick stays Google's word; a quota error, a missing property or an expired token is reported on its own line and never sinks the run. The command itself is free: it is your own site and your own Search Console.

### New: demand — quick wins and long tails from measured demand, not estimates

Ahrefs and Semrush answer "how much is this phrase searched?" with an estimate: a volume modelled from clickstream panels and scaled to a market, sold by the month, and off by an unknown factor for any one site. Search Console answers a narrower question exactly — how often was *this* property shown for the phrase, at what position, and how many of those people clicked — and `gsc-fetch` has been putting those rows in `gsc_daily` since the section above. That turns the two questions every SEO conversation comes back to — what is already within reach, and what are people asking for that we do not answer — into SQL over rows Google reported, rather than a model's guess about a market. Nothing in the answer can be invented, because nothing in it was generated.

`seo-intel demand <project>` (MCP: `demand_opportunities`) aggregates the last 28 days of `gsc_daily` (`--window`, clamped to the days actually fetched) and emits two kinds of finding. A **quick win** is a page × query pair the property already ranks for at positions 4–20 with at least 50 impressions in the window (`--min-impressions`), where either the click-through rate is under 60% of a baseline for that position — `ctr_gap`: the snippet is losing clicks the ranking has already paid for, and a title and meta description rewrite recovers them without ranking any higher — or the page sits on page two — `page_two`: internal links and depth move it onto page one — or `both`. Each carries `potential_clicks`, the additional clicks per window on the table — the impressions times the gap between the current CTR and the baseline CTR at that position, or, for a page-two row, at position 8, where a page-one landing would put it; `both` takes the larger of the two — and a one-sentence recommendation naming the query and the page. The baseline is `EXPECTED_CTR`, a position → CTR curve with the shape every published study agrees on — 28% at position 1, 15% at 2, 10% at 3, down to 2% at 10 and a flat 1% across page two — and round numbers so nobody mistakes it for a measurement of this site. It exists to rank rows against each other and to size an estimate; a query's real CTR depends on SERP features, intent and the brand, none of which a table knows, so `potential_clicks` reads as "about", never as a forecast, and the curve is a constant to replace with the property's own once enough history exists. A **long tail** is a phrase of three or more words the property is shown for (20+ impressions) at an average position of 10.5 or worse while no page × query row puts any page on page one. Both checks are needed: the query grain's position is an impression-weighted average over every page shown for the phrase, so a page ranking 5th can hide behind a second page ranking 40th. The finding names the page most shown for the phrase when there is one (strengthen it under its own heading) and says so when there is none (a page is missing). Up to 50 of each, best first; `--format json` returns everything the terminal table cuts.

The findings go to the Intelligence Ledger as new rule-sourced types — `gsc_quick_win` and `gsc_long_tail`, plus `gsc_decay` below — and they are written with `complete: true`, the flag from the finding contract above that lets a run resolve what it did not emit. That is honest here in a way it is not for a capped audit: every run reads the whole property for one window, every page the API reported and not a sample, so a quick win absent from this run is absent because the position moved or the CTR recovered, and marking it resolved is what happened rather than a guess. The one read that is not the whole property is a fetch that hit its row cap (`coverage: partial`); the rows it dropped are exactly the low-click rows a quick win tends to be, so such a run writes what it found and resolves nothing. The registry keeps them apart from the model's `quick_win` and `long_tail` on purpose — the same words, a different provenance; the model's are hypotheses about a market, these are facts about this property — so the two never share a card or a fingerprint. Because they are rules, `search_review` lists them under `opportunities` as facts to weigh next to the model's gaps, and `list_problems` carries them with `source.kind: rule`. The content loop reads them too. `run_content_loop` (and `seo-intel loop`) gives a `gsc_quick_win` and a `gsc_long_tail` the highest source weights in its ranker — above citability and content gaps, keyword gaps and the model's long tails — but the weight is one factor of a candidate's leverage, not a veto. Leverage is priority × source weight, × 1.25 when the gap carries a decision-stage intent, and a measured row's priority comes from its size: a quick win is high from 50 potential clicks, a long tail from 100 impressions, medium below that. So a measured query outranks an inferred gap in the same priority band (the one exception is a citability gap with a decision-stage intent, whose bonus edges it ahead), a high-priority inferred gap — and a content gap is high unless the model said otherwise — still outranks a small measured row, and when two candidates name the same topic the dedupe keeps whichever carries the higher leverage, measured or not. The intelligence-data section of the draft prompt behind `draft_blog_prompt` and `blog-draft` opens with a "Measured demand" block, ahead of every inferred table and marked as counted, not inferred, because a writer who treats the two alike will spend the post on the guess. A quick win carries its page URL into the loop, so when it is the candidate drafted, the draft strengthens the page that already ranks rather than opening a second one on the same query.

`seo-intel trends <project>` (MCP: `demand_trends`) is the paid half of the same module. It takes the page grain over the current window and the same-length window ending the day before, and reports a **decay** where a page's clicks fell 40% or more from at least 10 clicks, and **growth** where they rose 40% or more from that floor; the floor keeps 3 → 1 from reading as a trend. Each entry carries both windows' clicks, impressions and position, and its recommendation names the lever the two windows point at rather than a generic "look into it": the page is gone (check it is live and indexed), the position slipped (recover the ranking), impressions fell with position held (demand moved, perhaps with the season), or both held while clicks fell (the snippet converts less). Decays are filed as `gsc_decay` with scope `history` — a third scope beside `own-site` and `competitor`, paid without a new gate because everything that is not `own-site` already is — and growth is returned but not filed. When the fetched history does not yet reach back two full windows the comparison is skipped and nothing is written, since a short previous window would make every page look like growth; a smaller `--window` fits two into what is fetched. History is the Solo line — `brief`, `velocity`, and now `trends` — and the scheduled `run` computes all three findings after each crawl, trends included, because that is the one place history accumulates unattended. Both commands and both tools ride on the Agent Harness manifest as `demand` (free) and `trends` (pro).

### New: bing-links — backlinks from Bing Webmaster Tools, automatically

Search Console's Links report has no API. `gsc-fetch` and `gsc-inspect` now reach everything else the Search Console UI shows without the UI, but links still arrive by one route only: a person opens the report, exports "Latest links", saves the CSV under `links/` and runs `backlink-import`. That export has the linking URL and a date and nothing else. It does not say which of your pages is linked or what the anchor text is, so the audit's "which of your pages receive no links" had nothing to count until `--live` had fetched every linking page to recover them. Bing Webmaster Tools has an API, and its link reports include both: for each of your pages with inbound links, the pages linking to it and the anchor each one uses. The Google export never had either.

`seo-intel bing-links <project>` (MCP: `fetch_bing_links`) reads them into the same `backlinks` table. `GetLinkCounts` lists your pages that have inbound links and how many. That list is read first, up to 20 API pages, so the targets can be ranked. Then the 50 most-linked (`--max-targets`) go through `GetUrlLinks`, two at a time, for the linking pages and their anchors. A linking page on your own host is skipped: an internal link is not a backlink, whatever the report calls it. The site is `--site-url`, else `bing.siteUrl` in the project config, else matched from `target.domain` against the verified sites the key's account can see (https before http, then the exact host before its www or bare variant). A miss lists the sites the account does have, so the fix is a config line rather than a guess. `--dry-run` resolves the site and prints the plan without a link request. The brief output lists the walked pages with Bing's inbound count and the linking pages stored, marks a target that was not read to the end, and names the cap that stopped the run; `--format json` returns all of it.

With two sources in one table, each row has to say who reported it. A new `origin` column holds the set as a sorted list: `gsc`, `bing`, or `bing,gsc`. `bing_checked_at` says when Bing last reported the link. Every row older than the column came from the export, so the migration marks it `gsc`. `source` could not carry this, because for a Search Console row it names the export file, which the audit shows. The merge respects what each source knows:

- A linking URL Bing reports for the first time is inserted with origin `bing`.
- A linking URL already stored gets `bing` merged into its origin. It gets a target page and anchor only where it has none, because a `--live` pass or an earlier Bing run already wrote them, and another of your pages that the same linking page links to is not an improvement. It keeps its source and import date.
- The columns the `--live` pass owns (`verify_state`, `http_status`, `link_present`, `rel_nofollow`, `checked_at`) are never touched. Bing having seen a link says nothing about whether it is on the page today, or whether it is followed.
- `backlink-import` does the reverse merge and adds `gsc` to a row Bing reported first.
- `--live` now respects both sources. A link it finds on the page overwrites the target and anchor, because what the page says today beats any report. A fetch that found nothing (blocked, unrendered, an error) keeps the stored values instead of nulling them, since erasing what Bing or an earlier fetch reported would throw away the only evidence there is.

One consequence of that last point: a Search Console row whose link an earlier `--live` run found, and a later run hit a bot wall on, now keeps its target. Its page stays counted as linked, where before it dropped out. Unknown is not gone. A link proved gone is still left out of the target analysis.

The audit's summaries now depend on origin. `summary.by_origin` counts rows and linking domains from Search Console, from Bing, and from both, and the brief output prints that line once Bing rows exist. `sample_note` names the sources the rows rest on; with no Bing rows it is the note the audit has always carried, word for word. Naming the sources matters for two reasons. The first is corroboration: a link both engines report was seen by two independent crawlers, the nearest thing to confirmation short of fetching the page. A link only one reports has been seen once, which makes it less attested but not doubtful. The second is the opposite temptation: merging two samples makes the table bigger, not complete. Bing reports the links its own index has seen, a different sample from Google's, also capped and lagging, so every summary says so and none of it may be read as a complete link profile.

`equity` splits `followed` and `nofollowed` from `unknown`. Neither source reports rel, so equity is known only for a link `--live` found on the page. A Bing report is evidence that a link exists, never that it passes equity, and `unknown_bing` counts those links. `targets_note` says how many linking pages have a known target, so the "pages receiving no links" list is read against how much of the profile it can see; Bing's targets count there without `--live`. With no rows at all, the audit's `missing_inputs` names both routes.

`qualify_link_prospect` changes the same way. Its caveat is now the audit's `sample_note`, and `reported_by` names the origins of the domain's links. A domain whose links nothing has checked now gets a new verdict, `already_linked_unverified`. It used to get `already_linked_nofollow` with no evidence for it: every Bing row is unchecked until `--live`, and unchecked Search Console rows had the same problem before. An agent that matches on the verdict strings will see the new value.

Every request counts against the key's daily quota, and Bing publishes no rate limit to stay under, so one budget covers the whole run and is shared by every worker: 300 requests (`--max-requests`), `GetUserSites` included.

- When the budget runs out, no new request starts and the result says `truncated`, with `stopped_reason: 'max_requests'`. A paged list longer than 20 API pages is cut there and also marked `truncated`.
- A 429, or an error whose message mentions quota or throttling, stops every worker at its next request, with `stopped_reason: 'quota'`.
- Either way, each target's links are stored as soon as that target is done, partial pages included. A stopped run keeps what it fetched, and the next run re-reports it harmlessly because the upsert is idempotent.
- A server error or a timeout on one target is recorded in `errors[]` and the run goes on. A rejected key, an unverified site or an unexpected shape stops the run, and the error names the fix.
- The key travels in the query string, which is Bing's scheme, so no request URL is ever put in an error message or a debug file.

The scheduled `run` (Solo) fetches Bing's links after each crawl when `BING_WEBMASTER_API_KEY` is set. It walks the 20 most-linked pages rather than the interactive 50: the quota is daily, and a 6-hourly cron would otherwise spend it on re-reports the upsert only confirms. A quota stop or a missing site is reported on its own line and never sinks the run. The command itself is free, since these are your own site's links. The Agent Harness manifest gains a `bing-links` capability (free, phase `collect`), and `.env.example` documents the key, which comes from Bing Webmaster Tools → Settings → API access.

A note on the response shapes: they were written without access to Microsoft's documentation, which was unreachable when this was built. Every endpoint, method and field name therefore comes from prior knowledge of the API, not from a live response. They all live in one constants block, `BING_API` in `lib/bing-api.js`, so a correction is a one-line edit. Fields are read case-insensitively, and the payload is accepted under the WCF `d` wrapper or at the top level. A response that still does not fit fails loudly with the first 500 characters of its body rather than storing nothing, because a run that silently stored nothing would read as "Bing sees no links to you", which would be a false finding. `--debug` writes the first raw body of each method called (`GetUserSites` when the site is matched, `GetLinkCounts`, `GetUrlLinks`; a non-JSON body exactly as sent; the key redacted) to `reports/<project>-bing-<Method>.json`. Compare them with `BING_API.fields` and add the spelling Bing actually uses.

### OAuth tokens move to `~/.seo-intel/tokens/`

`seo-intel auth google` wrote its tokens to `.tokens/` inside the package directory. For a global install that directory sits inside `node_modules`, so every `npm update -g` silently disconnected Google; and the files were created with the default mode, so on a shared machine the refresh token — a standing credential for the account — was readable by every other user. Tokens now live beside `install.json` under `~/.seo-intel/tokens/`: the directory is created `0700` and each file is written `0600`, and tightened again on every save, so a file left loose by an older version is fixed the next time it is refreshed. A token file in the old location is moved over automatically the first time it is needed, and `seo-intel auth google --disconnect` removes both copies so a disconnect cannot be undone by the migration.

### `gsc-platform --api` uses the connected Google account

`--api` demanded `GSC_ACCESS_TOKEN` even when the account was already connected, which made the OAuth connection worthless for the one command that talks to the Search Console API. It now uses the connected account, refreshing the token as needed. `GSC_ACCESS_TOKEN` still wins when set — that is the override for CI and hand-issued short-lived tokens — and when neither exists the error names the command that fixes it.

### Changed: one implementation per question

Nine questions had two or three answers. `shallow`, `decay`, `headings-audit`, `orphans`, `entities`, `schemas`, `friction`, `brief` and `velocity` each ran their own SQL inline in `cli.js`, and the Agent Harness capability behind the same name ran a second copy in `agent-harness.js`, and the HTML dashboard a third for the four it shows. The copies had drifted: the harness and the CLI filtered competitors differently, sorted differently, and parsed their options differently, so an agent and a person asking the same question of the same database could get different answers and neither could tell. Each question now has one implementation, and the CLI, the harness and the dashboard call it:

- `analyses/competitor-pages/` — `findShallowPages`, `findDecayingPages`, `auditCompetitorHeadings`
- `analyses/entity-coverage/` — `findOrphanEntities`, `getEntityCoverage`
- `analyses/schema-coverage/` — `getSchemaCoverage`
- `analyses/history/` — `getCrawlBrief`, `getPublishingVelocity`
- `lib/friction.js` — `findFriction`
- `lib/content-pages.js` — `isContentPage`, the one filter for app routes, auth pages and other non-content URLs
- `lib/project-config.js` — `readProjectConfig`, `listProjectConfigs`, `findProjectByDomain`, reading `config/` from the package directory rather than the working directory

`agent-harness.js` still exports `loadConfig`, `listProjects` and `isContentPage` under their old names, and every harness capability returns the shape it returned before. `cli.js` shrinks by about 490 lines and `agent-harness.js` by about 220. Every command's output was compared before and after on two seeded databases, and all of it is byte-identical except where the list below says otherwise; four new test suites (`competitor-pages`, `coverage`, `history`, `shared-lib`) pin the modules.

Where the copies disagreed, one answer had to win. These are the places the output changes:

- The harness `decay` and `velocity` capabilities now order their results the way the CLI always has.
- An option given as `0` is honoured (`--max-depth 0`, `--depth 0`, `--months 0`, `--min-mentions 0`) instead of being read as "not given"; a non-numeric value, and a negative `--days`, fall back to the default instead of producing `NaN` in a query.
- The project-name guard (letters, digits, `-` and `_`) the harness applied now applies to the CLI too, so a config name that could reach outside `config/` is refused everywhere; `schemas` says so and names the rename rather than reporting a missing config.
- `brief --format json` and the harness `brief` capability list each competitor's new pages newest first and its changed pages most recently crawled first, and the JSON's keyword and schema gaps come from each competitor's ten newest pages, as the text brief's always did.
- `friction` filters and orders one way on every surface, the CLI's.
- `listProjectConfigs` returns projects sorted by name, and `config/example.json` is no longer offered as a project when a domain is matched.

`seo-audit.js`, the original single-page audit script, now prints a notice on stderr that `seo-intel crawl-url <url>` supersedes it and that it will be removed in a future release; it still runs.

### Fixed

- `page_contract` summed overlapping CSV exports for one page. A "Last 28 days" export and a "Last 3 months" export of the same URL both counted, so the page was credited with the same impressions twice and could clear the demand floor on duplicated data. Page-level evidence now comes from one window only, the freshest declared — the rule the property-wide context already followed.
- Problem lists that contained a schema type mismatch sorted unpredictably. The insight-type registry declared `schema_specificity` as `error`, the audit's own word, while `list_problems`, `search_review` and the dashboard rank `critical` / `warn` / `info`. An unranked severity made the comparator's subtraction `NaN`, so those findings fell through to the difficulty tie-break against everything else while everything else was ordered by severity — an inconsistent comparator, and the order of the whole list was whatever the sort engine happened to do. The registry now says `critical`, and `lib/problems.js` normalizes every severity it copies onto a problem (`error` → `critical`, anything unknown → `warn`), so no unranked value reaches the sort again.
- The README listed `blog-draft` and `loop` in the Free command table, and called blog drafts free in the prose and the License section, although both have run through the Solo gate since 1.6.0. The counts were right and the phrasing was clean; only the placement was wrong, which no prose check sees. Both rows now sit under **Content production** in the Solo table, the skill's tier tables say the same, and the layer checker reads every command row in the README tables and compares its placement with the `requirePro()` gate that command runs through in `cli.js`, so `npm run check` fails the next time a row sits in the wrong tier.
- CI never tested a pull request's code. The smoke-test job installs `seo-intel@latest` from the npm registry, so every step in it exercised whatever was last published. A new `unit` job runs the repo's own test suite and the layer check against the checkout, on Node 22 and 23.

## 1.7.1 (2026-09-15)

### New: Search Review — the decide phase

Everything before this collects, extracts, scores, or verifies. Nothing answered "so what do I do about this site?" in one call. `seo-intel review <project>` and the MCP tool `search_review` do. They triage every known own-site finding into three buckets and one reassurance list:

- **needs_input** — blocked on a person: missing evidence, or a judgment no detector can make. Kept short on purpose; growth ideas never land here.
- **safe_now** — hygiene that ships with a fix template. Correctness, not investment, so an agent may work these unattended.
- **opportunities** — keyword, content, and positioning bets to weigh with the person.
- **working** — checks that passed. Withheld entirely on a stale or missing crawl, because a wrong green tick stops someone looking.

Pass `--url` (CLI) or `urls` (MCP) to fold `page_contract` decisions in: blocked recommendations land in `needs_input` with the exact input that unblocks them, and allowed work lands in `safe_now`. The dashboard shows the same triage above the Problems card. Free: it reads only your own site.

### Hermes: install straight from GitHub

`hermes/seo-intel/` is now an Agent Plugins v1 package. Paste `https://github.com/Ukkometa/seo-intel/tree/main/hermes/seo-intel` into Hermes Desktop's **Install plugin** dialog, or run `hermes plugins install Ukkometa/seo-intel/hermes/seo-intel`, and Hermes detects both halves: the agent half (the SEO Intel skill plus the MCP server) and the desktop half, a Search Review pane with a status-bar chip that can hand any item to a Hermes agent as a brief. `seo-intel hermes install` copies the same package from an npm install.

The package is a folder of its own rather than the repository root because Hermes security-scans the whole plugin root at install time, and a crawler codebase is not a plugin. The Python backend gained a `/review` route, no longer defaults to a hardcoded project, and keeps its task queue under Hermes's `plugin-data/` so updates and reinstalls preserve it.

### Fixed

- `list_problems` returned a bare number in `affected_urls` for backlink reclamation problems, because the ledger stores a page *count* there. It is always an array now, as documented.
- An MCP server launched through `npx` (Hermes, the Claude Code plugin) created its own empty database inside the npx cache. It now shares the database the CLI registered in `~/.seo-intel/install.json`.
- The skill description was over the 1024-character Agent Skills limit, which made portable hosts skip the skill entirely. Trimmed; the full tool list stays in the body.
- Surface counts said 17 free tools of 28 or 33. The code had 22 free of 33 and now has 23 of 34; every surface says so, and the release checker verifies the free count as well as the total and checks the version on every site surface by context.
- The release checker's `--fix` appended a stray number to version strings on some site surfaces. Fixed before it reached a deploy.

## 1.7.0 (2026-09-02)

### New: backlink audit — what is wrong with the links you already have

Search Console reports the links Google actually attributes to your site, and until now seo-intel ignored them entirely. `backlink-import` reads that export; `backlink-audit` interrogates it.

This is deliberately **not a link index**. Ahrefs crawls the open web and will always cover more of it. What an index cannot tell you is which links *Google* attributes to you, and it has none of your query data or citability scores to join against — so the audit asks the questions an index does not.

**Reclamation is usually the highest-yield output.** Brand terms are already derived from your own site — the registrable domain plus the names in your `Organization` / `WebSite` / `Product` markup — so the audit can spot domains linking to you under a product or brand name you no longer use. Those are existing relationships: far cheaper to correct than new links are to earn, and one outreach fixes every page on that domain. On a real project it surfaced 74 domains and 367 pages pointing at a former brand, with the top twelve covering two-thirds of them. Nothing about this is industry-specific — any project that renamed a product, rebranded, or moved domain has the same pattern.

Also reported: followed versus `nofollow`/`ugc`/`sponsored`, how much of the profile rests on a single domain, and which of your pages receive no links at all.

`--live` fetches the linking pages to recover the **target URL and anchor text**, neither of which Search Console exports.

**Absence is only reported when absence was observable.** A site that blocks bots, or that renders its links client-side, has told you nothing — those are `unknown`, never a lost link. Building this the naive way reported 29 dead links out of 60 checked; counting only pages that actually served their links to a crawler, the real figure was 3.

Every summary states that the export is a capped, lagging sample rather than a complete profile.

### New: `qualify_link_prospect`

The tool does not suggest prospects — without a link index, any such list would be generic filler. Instead it scores a candidate domain you bring to it: whether it already links here and how, whether those links point at an outdated brand (in which case the ask is an update, not a new link), how saturated your profile already is with it, and which of your pages most needs the link. The agent does discovery; the local database does qualification.

Three new MCP tools: `import_backlinks`, `backlink_audit`, `qualify_link_prospect`. All free — it is your own Search Console data about your own site.

## 1.6.1 (2026-08-27)

### Fixed: a page could be stored twice, and every lookup read the stale copy

`normalizePageUrl` collapsed `/index.html` and stripped fragments, but left a trailing slash alone on non-root paths. So `/docs` and `/docs/` were two pages. A re-crawl wrote the fresh row under one spelling while every analysis kept resolving the other, and the stale copy won because it was written first.

This is not theoretical: on a real project a page re-crawled the same day still reported its April content — 524 words, no body text, no headings — while the fresh row sitting beside it had 999 words and 15 headings. Any agent asking what that page needed was told about a version five months gone.

Non-root trailing slashes now collapse, so the two spellings are one page. `seo-intel prune-duplicate-urls [project]` cleans up rows written before the fix: it reports by default and deletes only with `--apply`, keeps whichever copy the normalizer would now produce, renames the fresher row onto that URL rather than discarding it, and re-files the survivor under the domain matching its host — duplicates were often the same page filed under both a subdomain and its parent. Child rows are discovered from the schema rather than a hardcoded list, because the hardcoded one was wrong: `links` references pages through `source_id`, not `page_id`.

### Fixed: `page_contract` trusted crawl data of any age

It checked whether query evidence existed but never how old the crawl was, so it would hand back a confident decision built on a months-old snapshot — the failure it exists to prevent. `evidence.crawl` now reports the crawl age, marks anything past 30 days stale, names a re-crawl as a missing input, and attaches the caveat to crawl-derived advice. A URL that was never crawled is reported as its own state rather than folded in with stale.

## 1.6.0 (2026-08-22)

### New: `page_contract` — decisions from demand, not from what the page looks like

Asked "what does this page need?", seo-intel could previously answer only with structure, because structure was all it held: Search Console CSVs were parsed when the dashboard rendered and thrown away, so no query data ever reached the database. An agent given nothing but schema signals recommends schema work for every question it is asked. That is the tool offering one instrument, not the model being unreliable.

Three things change that.

`gsc-import <project>` persists Search Console query exports. Each export is recorded with the scope its own `Filters.csv` declares, so an export taken with a Page filter becomes page-level evidence and an unfiltered one is explicitly *not* evidence about any individual page.

Branded classification is derived from the site's own data — the registrable domain plus the names in its `Organization` / `WebSite` / `Product` markup — and the derived list is returned so it can be corrected. Names that are purely category descriptions are rejected: a site whose schema calls it a "Solana Swap Aggregator" must not have real category demand reclassified as navigation. Brands that appear nowhere in the markup go in `brandTerms` in the project config.

`page-contract <project> --url <url>` then returns a decision — `expand`, `consolidate`, `reposition`, `protect`, or `no_action_yet` — computed from thresholds rather than judgement, together with `blocked_recommendations`: the advice that must **not** be given yet, each carrying the exact input that would unblock it. The matching MCP tool tells agents to treat those blocks as binding.

Demand evidence gates content *investment*. It does not gate correctness: invalid markup and indexability faults appear under `allowed_now` and stay actionable even when every content decision is blocked.

### Fixed: schema-audit no longer mistakes product pages for documentation

`product_on_software_surface` judged by hostname, so a company selling its API from `api.example.com` had its real commercial lander flagged as mistyped — 18 false positives on a live project. The rule now requires a page to look like documentation *and* show no pricing or purchase signals before `Product` is questioned, and it is a warning rather than an error. The `product_without_offers` finding, which is what Search Console actually rejects, is unchanged.

### New: the competitor analyses finally reach agents

Eleven features sat behind the Solo paywall and nine of them had no MCP tool at
all. A Solo subscriber working in Claude Code could reach `scan_site` and
`get_competitor_positioning` and nothing else, so most of what they paid for was
only available if they opened a terminal. Six of them are now native tools:

- `gap_intel` — topic gaps against competitors, ranked by buyer intent
- `find_shallow_competitor_pages` — competitor pages ranking on thin content
- `find_decaying_competitor_pages` — competitor pages gone stale
- `audit_competitor_headings` — full H1-H6 outlines of competitor pages
- `get_entity_coverage` — entities competitors cover that you never mention
- `find_competitor_friction` — competitor pages forcing a sales call where the
  visitor wanted an answer

All six read existing crawl data, so they return immediately and make no network
calls. The MCP surface goes from 22 tools to 28.

### Changed: content production moves to Solo

`blog-draft` and `loop` leave the free tier, and `run_content_loop`,
`draft_blog_prompt` and `prescore_draft` are now gated in MCP. Free is 17 of the
28 tools.

The line has moved, deliberately. Reading and auditing your own site stays free
and always will: the AI Citability Audit, `rescore`, `tech-audit` and every
own-site digest are what make the tool worth installing, and putting them behind
a licence would mean nobody ever sees it work. But the content loop is "do the
work for me" rather than "show me my data" — used repeatedly, high value per
call, and only reached after the free audit has already proved the product.

### Fixed: three ways the tiers were lying

The capabilities manifest advertised `orphans`, `js-delta` and `blog-draft` as
`pro` while `lib/gate.js` let all three through free, so platform integrators
reading `capabilities` believed they needed a licence for features they already
had.

The English pricing card on the site listed **"Competitor gap analysis"** as a
free feature. That is the paid differentiator, and it had been advertised as free
to every English visitor.

The MCP boot banner and the upgrade message shown when a gate fires both carried
hardcoded counts that had drifted. Both now derive from the registrations, and
the server refuses to boot rather than report a count it could not compute.

`check-layers` missed all three because it only compared in one direction and
could not see tools registered from a table. It now parses the capability
manifest, asserts no paid feature appears in the Free pricing card, and counts
table-registered tools.

## 1.5.55 (2026-08-20)

### Fixed: the Intelligence Ledger was dropping insights on the floor

Insight types were hardcoded in three places that had drifted apart: the grouping in `getActiveInsights`, the type allowlist in `list_problems`, and the dashboard's rendering. `citability_gap` had been written to the table since v1.2.0 and appeared in none of them, so every one of those insights was stored and then silently discarded. On a real project that was 109 findings the tool had already computed and never showed anyone.

All three now derive from one registry, `lib/insight-types.js`. Declaring a type is enough to make it group correctly, reach agents through `list_problems`, and render on the dashboard. A type written by a different version than the registry still comes through instead of vanishing, and a single malformed row no longer takes the whole dashboard down with it.

### New: the modern audits accumulate instead of just printing

`entity-audit`, `triangulation`, `geo`, `gsc-platform`, and the new `schema-audit` now write their findings to the Ledger. They dedupe by fingerprint, so re-running an audit updates a finding rather than adding a second copy, and marking one **done** or **dismissed** on the dashboard keeps it from coming back on the next run. A new **Own-site Findings** card groups them all, and because they analyse your own site they are free — including through `list_problems`, which previously kept every Ledger-derived problem behind the paid gate.

### New: `schema-audit` — is this the right schema type?

Coverage checks ask whether markup exists. This asks whether the type is correct and whether it carries what Google actually requires.

- `Product` on an API, docs, dashboard, or app surface, where `SoftwareApplication` or `WebApplication` is the typed match.
- `Product` with no priced `offers`, `aggregateRating`, or `review` — the combination Search Console reports as invalid.
- `offers.price` without `priceCurrency`.
- `SoftwareApplication` with no offers or rating, so it cannot earn the app rich result.

A price of `0` counts as a price: a free tier is a real offer. Runs on existing crawl data, no network and no model.

## 1.5.54 (2026-08-19)

### New: modern multi-surface SEO audits

Four commands for the surfaces a classic on-page audit does not reach. All four are free, run on existing crawl data, and print `--format json` for agents.

- `entity-audit <project>` maps `Organization` JSON-LD and its `sameAs` identity links: URL syntax, HTTPS, duplicates, and whether the block sits on the homepage or `/about` rather than being copied across subpages. `--live` resolves redirecting entity URLs and looks for your canonical host in reachable profile HTML. A profile that blocks bots is reported as **unknown**, never as a missing link.
- `triangulation <project>` scores docs and posts on three proof signals: an embedded YouTube iframe, a direct link to active source on GitHub, and matching `TechArticle` or `SoftwareSourceCode` markup. Local runs never mistake an outbound video link for an embed; `--live` confirms the iframe.
- `gsc-platform <project> --input <file>` compares Search Console query exports across your website and your verified platform properties, and separates queries the platforms rank for but your site does not from queries where both surfaces compete. `--api` is opt-in and needs configured property IDs plus `GSC_ACCESS_TOKEN`.
- `geo <project>` audits technical pages for the shape generative search can actually quote: a self-contained opening definition, flat lists, language-tagged code blocks, and, with `--live`, real copy controls. Pages with no stored body text are reported as skipped rather than scored, so a thin crawl cannot masquerade as thin content.

`--live` checks in all three network-capable audits run several requests in parallel instead of strictly one at a time, which turns a long serial wait on a large site into seconds while keeping output order deterministic.

### Fixed: dependency security patches (hono, express, ajv, express-rate-limit)

Bumped five transitive dependencies pulled in by the MCP SDK, closing 12 published advisories (4 high, 6 moderate, 2 low): `hono` to 4.13.3, `@hono/node-server` to 1.19.17, `fast-uri` to 3.1.5, `ip-address` to 10.5.0, and `body-parser` to 2.3.0. Lockfile-only change; no declared dependency range moved, so nothing differs for anyone installing seo-intel.

Most of these sit behind the SDK's optional HTTP transport (`hono`, `@hono/node-server`, `body-parser`, and `ip-address` by way of `express-rate-limit`). seo-intel's MCP server runs over stdio and never opens an HTTP listener, so that group was never reachable. `fast-uri` arrives through `ajv` and is used for schema validation; those advisories cover host confusion when parsing remote URI authorities, which local tool schemas do not exercise. A hygiene patch either way.

### New: `npm run check` — layer coherence gate

`scripts/check-layers.js` derives what is true from the source itself — `FREE_FEATURES` in `lib/gate.js`, every `requirePro()` call site, the `registerTool()` list in the MCP server, `TIERS` in `lib/license.js`, the AEO signal weights, and the `package.json` version — then verifies every surface that repeats those facts: README, LICENSE, SKILL.md and its three mirrors, the plugin manifests, both storefronts, and the `llms.txt` / `llms-ctx.txt` pairs.

Four layers are enforced: **versions** agree everywhere, **mirrors** are byte-identical to `skill/SKILL.md`, **counts** (MCP tools, AEO signals) match the code, and **gating** contains no stale pre-v1.5.41 phrasing, no free feature inside a Solo pricing card, and a Solo card that actually mentions competitors.

- `npm run check` reports and exits non-zero on drift, so it works as a release gate or CI step.
- `npm run check:fix` repairs what is mechanically repairable — version strings and file mirrors. Prose is reported with `file:line` rather than rewritten, because a checker should not invent marketing copy.
- `npm run check:json` emits `{ ok, truth, findings, fixed }` for scripting.
- Site checks are skipped rather than failed when the site checkout is absent, so it runs anywhere. Set `UKKOMETA_SITE_ROOT` to point at a non-default location.

On its first run it immediately caught two claims that the manual pass had missed: SKILL.md advertising "15 native MCP tools" (there are 22) and "6 citability signals" (there are 7 — AI-crawler access shipped in v1.5.47).

This replaces `scripts/sync-version.js`, which no longer existed. It had been written into `scripts/`, which is gitignored, so it was never committed and was eventually lost — taking the release gate with it. `check-layers.js` and `sync-plugin.js` now carry explicit `.gitignore` exceptions.

### Fixed: every surface now describes the actual free/paid split

The v1.5.41 monetization line — everything about your own site is free, Solo adds competitors, scheduling and history — had only ever been applied to `lib/gate.js`. Every document describing the product still sold the pre-v1.5.41 model, which meant the free tier was advertised as far weaker than it is, and several genuinely free features were presented as paid.

- **README:** the command tables listed `extract`, `keywords`, `orphans` and `js-delta` as Solo — all four are free. The Free table omitted `scan`, `crawl-url`, `aeo`, `rescore`, `blog-draft`, `loop`, `graph`, `watch` and `tech-audit` entirely. Both tables rewritten from `FREE_FEATURES`.
- **README licensing section** claimed the free tier was capped at "1 project, 500 pages/domain". Free has always been `Infinity` on both in `lib/license.js`. Corrected to state no limits.
- **LICENSE:** Part 2 declared `extractor/` and `reports/generate-html.js` proprietary and requiring a Solo license, so the legal text forbade free users from the local extraction and dashboard that `gate.js` grants them. Both moved to the MIT layer, with a note recording the correction.
- **`seo-intel --help`** described `extract` as requiring Solo, and the dashboard generator called the free tier "crawl-only".
- **SKILL.md** said the MCP server exposes 21 tools; it exposes 22, of which 20 are free.

### Fixed: `crawl` no longer refuses to extract on the free tier
- Extraction of your own site has been free since v1.5.41, and `seo-intel extract` has run free ever since — but `seo-intel crawl` still forced crawl-only mode for unlicensed users and printed "AI extraction requires Solo/Agency". Free users could get their pages extracted, they just had to know to run a second command. The gate is gone, so `crawl` extracts inline like it does with a license.
- `seo-intel --help` described `extract` as "(requires Solo/Agency)" for the same reason, and the dashboard generator said the free tier was "crawl-only". Both now state the real line: everything about your own site is included, and Solo adds competitors, scheduling and history.

### New: `seo-intel prune-fragments`
- Removes page rows stored under a URL fragment by crawls predating the fix above. Reports by default and changes nothing; pass `--apply` to actually delete, and `--format json` for scripting. Rows whose real page is already stored are reported separately from those that would need a re-crawl.

### Light mode is now the default, dark is one click away
- The dashboard, setup wizard and site graph all open in a **light theme** by default, matching ukkometa.fi. Every surface keeps a **Dark** toggle in its header, and the choice persists (`localStorage`) and is **shared across all three** — pick dark in the dashboard and the site graph opens dark too. The theme is applied before first paint, so there is no flash on load.
- The dark palette is unchanged from previous releases, so nothing is lost by switching back.
- Light values were contrast-checked against both the page and card backgrounds; everything used for text clears WCAG AA. Muted text and the signal colors are deliberately darker than the marketing site's equivalents, because in a dashboard they label real data.
- Charts, scatter plots and the force-directed graph re-color themselves on toggle rather than needing a reload. Chart series colors are darkened in light mode so they stay distinguishable on white.
- The crawl terminal's **log pane** deliberately stays dark in both themes — a light log pane reads as a text box rather than as output. Its title bar and command toolbar (Crawl / Extract / Keywords / …) follow the theme like any other control, since those are buttons you click rather than output you read.

### Fixed: page counts no longer inflated by `#anchor` links
- The crawler treated `/pricing` and `/pricing#faq` as two different pages, so a site with anchor-based navigation was crawled, stored, scored and counted several times over. A fragment identifies a position **inside** a document, not a separate document, so it is now stripped before a URL is queued. On a typical one-page nav this removed 7 phantom pages from a single homepage.
- This also inflated "Pages Crawled", made extraction re-run on the same document under each anchor name, and gave one page several citability scores.
- **Existing databases:** run `seo-intel prune-fragments` to see how many of these rows you have (it only reports), then `seo-intel prune-fragments --apply` to remove them. Re-run `seo-intel html` afterwards to refresh the counts.

### Fixed: pages that were linked fine are no longer reported as orphans
- Orphan detection matched links to pages by exact URL string, so a link written as `/en/#contact`, or against `www` when the page was stored without it, never resolved to the page it pointed at. The page then showed zero inbound links and was reported as an orphan. On ukkometa.fi **every single reported orphan was a false positive.**
- Links and pages are now matched on a normalized key (fragment, `www.`, protocol, trailing slash and a trailing `index.html` are all ignored), and rows describing the same real page are merged into one node instead of competing for its inbound links.
- Machine-readable endpoints (`llms.txt`, `skill.md`, feeds, sitemaps) are no longer counted as orphans — nothing is meant to link to them.
- When a project has no stored link data at all, orphan count now reports as unavailable with an explanation, instead of declaring every page an orphan.
- The `graph` intel slice and the HTML site graph now produce identical numbers; previously they disagreed because they queried different domain roles and counted inbound links two different ways.

### Fixed: free features were documented as paid
- The `get_intel` MCP tool described its `audit` and `blog` slices as requiring Solo, and did not mention `graph` at all — but all three are free. Since a tool description is what an agent reads before deciding to call it, this hid free functionality from every MCP host. The CLI's `seo-intel intel --help` carried the same error. Both now match the actual gating: everything about your own site is free, only `competitor` needs Solo.
- The skill description listed 13 of the server's 22 MCP tools, omitting `setup_project`, `crawl_site`, `scan_site`, `tech_audit`, `rescore_page` and others.

### Fixed
- Site graph: selecting a node no longer throws. The subdomain color helper was scoped so that the detail sidebar could not reach it, which broke the cluster and subdomain fields on click.
- Site graph: internal-link edges and node labels are now legible instead of nearly invisible, on both themes.
- Setup wizard: several colors were hardcoded past their design tokens (primary button hover, "AI Smart Export" text, model recommendation badges, the locked-feature overlay), so they ignored the theme. All now resolve through tokens.

### Rebrand: OpenClaw is now the Agent Harness
- All user-facing copy (skill, README, setup wizard, CLI messages) now says **Agent Harness** — the agent framework that plugs into Hermes, Claude Code, Cursor, or any MCP host. ClawHub keeps its name as the registry (`clawhub install seo-intel` unchanged), and existing `openclaw` gateway commands, config paths, and env vars keep working.

### New: `~/.seo-intel/install.json` is now a capability manifest
- The self-registered install file now advertises **how** to invoke SEO Intel, not just where it lives: `entrypoints.cli` (subprocess + `--format json`), `entrypoints.mcp` (stdio server command), `entrypoints.harness` (in-process Node import), plus `docs` pointers to AGENT_GUIDE.md and the bundled skills. Any local agent harness can integrate from one file read — no env vars, no hardcoded paths.

### New MCP tool: `rescore_page` — the verify step, from any MCP host
- The per-URL citability re-check (before / after / delta on the raw-HTML "what bots see" lens) was previously reachable only via the CLI and the Node agent-harness. It's now an MCP tool, so Claude Code, Cursor, or any MCP host can close the act → verify loop directly. 22 tools total.

### New: citability measurement history
- Every AEO scoring run and every `rescore` now appends to a `citability_history` table (latest scores are unchanged — `citability_scores` still holds only the newest per page). This is what makes trends, per-page sparklines, and verified "lift captured" accounting possible across runs.

### New intel slice: `graph` (free)
- `seo-intel intel <project> --for graph` returns your site's internal-link graph — nodes (with latest citability score, role, inbound-link count) + edges + orphan detection. Feeds force-directed visualizations (the Hermes cockpit's new Site Graph view) and lets agents reason about structure: orphans, hubs, weak clusters. Available identically via MCP `get_intel(for=graph)` and the agent-harness.

## 1.5.53 (2026-07-01)

### New: Hermes Desktop cockpit bundle
- Added a sale-safe Hermes plugin bundle under `hermes/seo-intel/` with generic sidebar metadata, backend API bridge, and no personal paths or secrets.
- Added `seo-intel hermes install|remove` to copy the bundle into `~/.hermes/plugins/seo-intel`, using the existing `~/.seo-intel/install.json` resolver so npm installs and source checkouts both work.
- The bundle keeps SEO Intel read-only as the intelligence layer while Hermes remains the execution layer for agent briefs, tasks, and verification loops.

### Fixed: dependency security patches (hono, qs)
- Bumped transitive dependencies pulled in by the MCP SDK's optional HTTP transport (`hono` → 4.12.27, `qs` → 6.15.3), closing 10 published advisories (1 high, 9 moderate — CORS/cookie/auth-bypass issues in `hono`, a DoS in `qs.stringify`). seo-intel's MCP server only ever runs over stdio and never starts an HTTP listener, so none of these were actually reachable — this is a hygiene patch, not a fix for an exploited path. Lockfile-only change, no source edits.

## 1.5.52 (2026-07-01)

### New: per-project `sourcePath` — agent dispatch knows where the code lives
- Project configs can now declare `sourcePath` (an absolute path to the site's source — a git repo or a plain folder, both work; git-ness is auto-detected, never declared). Any local agent integration can use this to dispatch a fix directly into the right codebase instead of guessing.
- seo-intel itself self-registers its own install location to `~/.seo-intel/install.json` on every CLI run, so any local agent harness can find it without environment variables or hardcoded paths.

### Updated: product logo — gold to intel-blue
- The product mark now uses the brand's intel-blue accent instead of gold, matching the dashboard and site. Shows up as the dashboard favicon and in the npm package.

### New: `rescore <project> <url>` — close the agent loop
- Re-check a single URL's AI citability after a fix. Read-only re-measurement on the raw-HTML ("what bots see") lens, returning `before / after / delta` + the per-signal breakdown — so an agent (or you) can verify a change actually moved the score. Server-rendered fixes move it; JS-only fixes correctly don't.
- Available via the CLI (`--format json`) and the agent-harness (`run('rescore', project, { url })`).

### Improved: `intel --for audit` now emits ranked opportunities
- The audit slice now includes a ranked `opportunities[]` (each tagged `side: fix | attack` with real value/status/confidence/suggested_action/proof) plus a `summary` (counts + per-signal averages) — decision-ready data any agent or dashboard can act on directly. Flows through to the MCP `get_intel` and the agent-harness automatically.

### Renamed: `froggo.js` → `agent-harness.js`
- The agent integration entry point is now `seo-intel/agent-harness` (clearer name). The legacy `seo-intel/froggo` import still resolves to it, so existing code keeps working.

### Claude Code plugin — install the MCP server *and* skill in one command
- Added a Claude Code plugin marketplace. Claude Code users can install seo-intel with `/plugin marketplace add Ukkometa/seo-intel` then `/plugin install seo-intel@ukkometa` — one step wires both the MCP server **and** the seo-intel skill, with no manual `claude mcp add` or config editing.
- The existing `claude mcp add seo-intel "npx seo-intel-mcp"` (and Cursor/Cline setup) still works unchanged.

## 1.5.51 (2026-06-11)

### Fixed — LM Studio extraction now actually works (it was silently degrading)
Local extraction via LM Studio never functioned: every page fell back to degraded (regex) mode, so entity-level signals (entity authority, intent, keywords) came back empty even when a model was loaded and serving. Four stacked bugs:

- **Preflight hit the wrong endpoint.** It probed `/api/v1/models` (LM Studio's *native* API, shape `{models:[{key}]}`) but parsed it as the OpenAI shape `{data:[{id}]}` — so it always concluded "no models loaded." Now uses the OpenAI-compatible `/v1/models`.
- **Inference hit the wrong endpoint.** It POSTed to `/api/v1/chat` (returns `400 'input' is required`). Now uses `/v1/chat/completions`.
- **Unsupported `response_format`.** It sent `{type:'json_object'}`, which LM Studio rejects (`must be 'json_schema' or 'text'`). Now sends `text` and relies on the existing JSON-extraction/repair pass.
- **A few bad pages disabled the whole model.** Content/parse failures (a small model returning unparseable JSON for one long page) were counted as host failures and retired the local model for the rest of the run. Now only *transport* failures (host unreachable/timeout/5xx) retire a host; a single unparseable page just degrades itself.

Point at a loaded LM Studio model with `LMSTUDIO_MODEL=<model-id>` (e.g. `google/gemma-4-e2b`). Note: very small models (≈2B) still struggle to emit clean JSON for very long pages — use a 4B+ extraction model (Gemma E4B, Qwen 3.5) for higher coverage, or see `seo-intel models`.

## 1.5.50 (2026-06-11)

### New MCP tool: `setup_project` — zero → configured → audited, entirely from chat
The last setup gap in chat-native coverage: projects could previously only be created via the CLI or web wizard. An AI agent can now take a user from nothing to a configured, crawled, audited project without leaving the conversation.

- **`setup_project(project_name, target_url, …)`** writes the same project config the wizard produces — target domain, competitors, owned domains, analysis context (industry / audience / goal), crawl budget, and extraction model. Pairs with `suggest_models` for picking the local model first.
- Refuses to overwrite an existing project unless `overwrite=true`.
- MCP server now exposes **21 tools**; the full lifecycle (set up → crawl → extract → audit → problems → fix → draft → re-audit) is reachable from any MCP host.
- Model catalog: cloud analysis entry refreshed to **Claude Opus 4.8**.

## 1.5.49 (2026-06-08)

### New skill: `seo-autofix` — autonomous audit → fix → verify loop
SEO Intel already reports each problem with a concrete fix **and** a verification recipe. This skill turns that into a closed loop an AI code agent runs against a repo it has checked out — with the human in exactly one place: merging and deploying the branch.

- **The loop:** `run_crawl` → `list_problems` → for each problem, map the affected URL to its source file, apply the `fix_template`, **verify against a local preview before deploying** (`crawl_site` against `localhost`), keep it only if the problem signal clears, then collect verified fixes on one branch and `mark_problem_status(fixed)`.
- **Autonomy gate:** only `fix_difficulty ≤ 2` (deterministic structural fixes — missing meta/title, missing JSON-LD, orphan links, noindex conflicts) are applied autonomously. Judgment-heavy problems (positioning, content rewrites) are summarized for the human, never auto-applied.
- **Hard rules:** verify every fix against a real crawl (a `fix_template` is guidance, the crawl is proof — unverified edits get reverted); one branch, no push to `main`, no deploy, no publishing. The blast radius is a branch the human reviews.
- Lives in `skills/seo-autofix/` — distributed via the repo / skill directories.

### Fixed
- **CLI starts in ~100ms instead of loading the browser engine up front.** `cli.js` statically imported the crawl engine (Playwright + the HTML→markdown chain) at startup, so every command — even `seo-intel --version` — paid that import, which could stall for minutes on a cold module cache. The crawler now loads on first use (`crawl` / `run` / `scan`); all other commands skip it entirely. Measured: `--version` went from 143s (worst case observed) to ~110ms.

## 1.5.48 (2026-06-07)

### Local-model suggester — `seo-intel models` + `suggest_models` (MCP)
Extraction runs a small AI model once per crawled page. This makes it easy to pick the right **local** one — and is emphatic that local is the way to do it.

- **`seo-intel models`** — detects your GPU/VRAM and which models are already in Ollama, then recommends from a curated local set: **Gemma 4 E2B / E4B / 12B** and **Qwen 3.5 4B / 9B** (smallest → largest, with VRAM/speed/quality and the `ollama pull` command for each). `--format json` for machine output.
- **`suggest_models` (MCP)** — the same recommendation from any chat/agent, so an assistant can suggest a model for the user's hardware.
- **Both always carry a disclaimer: extraction should be done with a LOCAL model.** Cloud is a fallback, not the default — it sends every page's content off-machine, costs money at scale, and rate-limits, all for a task a 4–8B local model handles well, offline, with data never leaving the machine.
- Added **Gemma 4 12B** to the extraction model catalog (a quality step up from E4B that still fits ~10 GB cards).

### Fixed
- **MCP server boot is no longer blocked by the crawler dependency chain.** The `crawl_site` tool's crawler (which pulls in `turndown`) is now loaded on first use instead of at startup. Previously, if importing `turndown` was slow on a given machine, the entire MCP server could fail to start — no tools, no banner, no handshake. Boot now completes in well under a second regardless of crawler import speed.
- **Commands no longer hang when the license or update servers are slow or unreachable.** Two startup network paths had no effective cap: the license phone-home was awaited without a hard timeout (blocking commands like `status` for up to ~10s), and background update-check fetches kept the process from exiting until the OS connect timeout. The license check is now capped at 2.5s and degrades to cached/offline behavior, and one-shot commands exit as soon as their work is done instead of waiting on lingering background requests. Activation still works normally when the server is reachable.

## 1.5.47 (2026-06-07)

### AI-crawler access is now part of AI citability — and the audit runs from your agent
A page can be perfectly structured and still be impossible for an AI assistant to cite — because `robots.txt` blocks the crawler. AEO now checks for exactly that.

- **New citability signal: AI-crawler access.** `seo-intel aeo <project>` fetches each target domain's `robots.txt` and detects whether answer-engine crawlers (ClaudeBot, GPTBot, OAI-SearchBot, PerplexityBot, Google-Extended, Amazonbot, DuckAssistBot, and training crawlers like CCBot / Applebot-Extended) are allowed, plus the Cloudflare `Content-Signal: ai-train=no` directive. When the assistants developers actually use are locked out, the affected pages are **capped at 30/100** — on-page quality can't help a page the AI can't read. A new "AI Crawler Access" section appears in the audit, and a high-priority `citability_gap` is written to the Intelligence Ledger per blocked domain.
- The check is the only network call AEO makes (one `robots.txt` per target domain), it's best-effort, and a missing/unreachable `robots.txt` is treated as open. The pure scorer stays offline — robots verdicts are fetched separately and passed in.
- **New MCP tool `tech_audit`** — run the technical SEO audit (titles, meta, noindex/robots conflicts, redirects, canonicals, sitemap diff) straight from any MCP host, no shelling out to the CLI.
- **New MCP tool `scan_site`** (Solo) — one-shot full audit of any domain (crawl → extract → analyze → export) as a detached background job, mirroring `seo-intel scan`.
- **`run_citability_audit` (MCP)** now performs the same AI-crawler-access check and returns an `ai_access` verdict per domain.
- **Fix: `aeo` and `gap-intel` now emit clean JSON in `--format json`.** Both commands previously regenerated the dashboard after printing the JSON, and the dashboard step's progress logs (e.g. "Topic clusters loaded…") leaked onto stdout — breaking `JSON.parse` for agents and scripts. Dashboard regeneration is now skipped in JSON mode, so stdout contains only the JSON object.

## 1.5.46 (2026-05-29)

### Security — the local dashboard now accepts requests from localhost only
Hardened `seo-intel serve` against a class of browser-based attack that affects local web servers in general (cross-site request forgery and DNS rebinding). While the dashboard was running, a web page open in the same browser could send requests to `localhost` — and the command-stream endpoint additionally sent a wildcard `Access-Control-Allow-Origin`, which would have let such a page read its output.

- **Loopback-only gate:** every request is now checked at the door — the `Host` must be a loopback name (defeats DNS rebinding) and any `Origin` must be loopback too (blocks cross-origin / CSRF). Non-local requests get `403`.
- **Removed the wildcard `Access-Control-Allow-Origin: *`** from the terminal SSE stream — the dashboard is same-origin and never needed CORS.
- **Standard headers added:** `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'` (anti-clickjacking), `X-Content-Type-Options: nosniff`.

The server already bound `127.0.0.1` only; this adds the missing in-app checks. Same-origin dashboard use is unchanged. **Recommended update for anyone who runs `seo-intel serve`.**

## 1.5.45 (2026-05-29)

### The content loop in one command — `seo-intel loop` + `run_content_loop` (MCP)
Closes the loop from the agent's side: instead of running gap-finding, drafting, and scoring as separate steps, one invocation walks the whole content half — **rank the open gaps → draft the highest-leverage one → AEO-prescore → record it → queue for publish.**

- **CLI `seo-intel loop <project>`** (free): picks the top gap from the Intelligence Ledger (ranked by priority × source × AI-intent), drafts it with your chosen model, pre-scores citability, optionally auto-revises (`--revise k`) until it clears `--min-score`, marks the gap in-progress (the v1.5.42 write-back), and writes the approved draft to `reports/ready/<project>/`. Flags: `--topic`, `--count`, `--lang`, `--type`, `--model`, `--min-score`, `--revise`, `--no-queue`, `--dry-run`, `--format json`. `--dry-run` shows which gap it would target with no model call.
- **MCP `run_content_loop`** (free): the same ranking + selection, returned as a seeded draft prompt for the agent's own LLM (hand-back mode) — write the draft, then call `prescore_draft(project, topic)` to score and close the loop. `dry_run` to just see the target.
- New module `analyses/loop/orchestrator.js` (`runContentLoop`) backs both surfaces; the model writer is injectable so the CLI drives your cloud model while MCP hands the prompt to the agent.
- The queued draft carries front-matter (`status: ready`, score, tier, source gap) as a publish handoff — it does not auto-deploy.

## 1.5.44 (2026-05-29)

### New standalone skill: `ai-citability` — score AI citability with zero install, zero account
A drop-in Agent Skill (Claude Code / Cursor / Codex) that scores any page or draft 0–100 for how easily an AI assistant (ChatGPT, Claude, Perplexity, AI Overviews, Bing Copilot) can cite it — across the same six signals as the full AEO audit.

- **Truly self-contained:** pure Node, no `npm install`, no account, no API key, no network. Nothing is saved or sent. Drop the folder into your agent's skills directory and it works.
- **Markdown or HTML** input, from a file or stdin: `node scripts/score.mjs <file>` (add `--json` for machine output). The agent fetches the content however it likes — a local file, WebFetch, or the `crawl_site` MCP tool.
- Reports the overall score + tier, all six signal bars, the two weakest signals with concrete fixes, and funnels to the full `seo-intel aeo` audit for whole-site, entity-aware, historical scoring.
- Ships the exact scoring engine as the product (vendored from `analyses/aeo/scorer.js`), with a smoke-test drift guard so the standalone score never diverges from `seo-intel aeo`.
- Lives in `skills/ai-citability/` — distributed via the repo / skill directories, not the npm package.

## 1.5.43 (2026-05-29)

### New MCP tool: `crawl_site` — crawl any URL, no setup, no account, nothing saved
A zero-config crawl for any AI agent. Point it at a URL and it returns structured SEO/AEO data — no project to configure, no account, no API key, and nothing is persisted or sent anywhere.

- **Lightweight by design:** plain HTTP fetch (no browser, no Playwright download), same-origin BFS, honours `robots.txt` + crawl-delay, small page budget (default 10, hard cap 50). www/non-www and http/https are treated as the same site.
- **Returns per page:** title, meta description, canonical, indexability, headings, internal/external link counts, JSON-LD schema types, word count, and published/modified dates — plus a deduped list of discovered internal URLs.
- **Optional AI-citability (AEO) score** per page via `include_citability` (approximate in light mode — no entity extraction; run `seo-intel aeo` for the full score).
- **Knows its limits:** JavaScript-rendered / SPA pages under-report content (the response says so) — use `seo-intel crawl` (Playwright) for those, and install seo-intel for persistent history, the Intelligence Ledger, and competitor analysis.
- New modules: `crawler/light.js` (fetch crawler) + `crawler/html-extract.js` (pure regex HTML extraction, zero new dependencies).

## 1.5.42 (2026-05-29)

### The content loop now remembers its own work
Drafting a post used to leave the Intelligence Ledger untouched — so the same gap kept getting suggested even after you'd written about it. Now drafting closes that memory gap.

- **`blog-draft` writes back to the Ledger.** After a draft is generated and AEO-scored, SEO Intel records a `draft_created` insight and flips the matching gap(s) to `in_progress` — so they stop resurfacing until a re-audit re-scores the published page. Matching is precise (keyword/topic), and the write-back is best-effort: a Ledger hiccup never fails your draft.
- **MCP `prescore_draft` can close the loop too.** It gains optional `project` and `topic` arguments — pass them and the scored draft is recorded + matching gaps marked `in_progress`, identical to the CLI. Omit them for a pure, stateless score (unchanged default).
- When no `--topic` is given, the targeted gap is recovered from the draft's own frontmatter title or first H1.

### Fix — free-tier `blog-draft` no longer claims "no data" when you have citability gaps
`blog-draft`'s empty-state check only counted competitor-analysis gaps, so a free user whose gaps came from `aeo` (AI citability) or only from `keywords` could be wrongly told "No intelligence data found." It now counts citability and content gaps too, and points free users at `aeo` + `keywords` first (competitor gaps via `analyze` are Solo).

### Fix — MCP startup banner now reflects the real free/paid split
The `seo-intel-mcp` startup line (shown in your MCP host's logs) still listed `run_citability_audit`, `prescore_draft`, `draft_blog_prompt`, and `get_intel(audit/blog)` as paid. They've been free since 1.5.41 — the banner now says so, listing only competitor synthesis (`get_competitor_positioning`, `get_intel(competitor)`, the `analyses` export table) as Solo.

## 1.5.41 (2026-05-28)

### Your own site is now fully free — across CLI, MCP, and the dashboard
Everything SEO Intel can tell you about **your own** site is now available on the free tier: full crawl, AI Citability (AEO) scoring, keyword intelligence, programmatic template detection, orphan detection, JS-rendering delta, Search Console insights, blog-draft generation, and the complete dashboard. The daily problem-notification cron stays free too.

Solo (€19.99/mo) now focuses on the things a tool has to do that an AI agent can't do for itself:

- **Competitor synthesis** — gap analysis, keyword battleground, positioning, competitive landscape sections, and the competitor export/digest.
- **Automation** — the scheduled-crawl scheduler.
- **History & trends** — the crawl change brief ("what changed") and publishing velocity.

**CLI:** own-site commands (`aeo`, `keywords`, `templates`, `orphans`, `js-delta`, `blog-draft`, `gsc-insights`, `scan`, `extract`, `html`) no longer prompt to upgrade. `intel <project> --for=audit|blog` is free; `--for=competitor` is Solo.

**MCP:** `run_citability_audit`, `prescore_draft`, and `draft_blog_prompt` are now free tools. `export_intel` returns all own-site tables (pages, keywords, headings, links, technical, schemas, extractions, citability scores, and the Intelligence Ledger) for free; only the competitor gap-analysis history requires Solo. `get_competitor_positioning` remains Solo.

**Dashboard:** collapsed to a single template that gates sections individually — own-site analysis (citability, keyword inventor, top keywords, GSC insights, internal links, exports, drafts) renders on every tier; competitor and strategy sections render with Solo. The old separate free-tier dashboard codepath is gone.

## 1.5.40 (2026-05-28)

### Setup wizard — daily notifications now self-install
The notify loop is now opt-in via a single click. Setup-wizard's Done step gains a small "Daily problem notifications" card that toggles a managed `crontab` line via `lib/cron.js`. No more manual `crontab -e`.

- **New CLI:** `seo-intel install-cron [--schedule "0 9 * * *"] [--open] [--remove]` — install / replace / remove a managed cron line. Idempotent. macOS + Linux. Windows returns a clear "use Task Scheduler" message.
- **New library:** `lib/cron.js` exports `installNotifyCron`, `removeNotifyCron`, `getNotifyCronStatus`. Uses a `# managed-by-seo-intel` marker comment so we only touch our own entries — the user's other cron jobs are never modified.
- **Setup wizard card** (Step 6, Done): live status pill, one-click Enable/Disable button, default schedule 9am daily, intel-blue accent matching the visual brief tokens. Polls `/api/setup/cron` on step entry; toggle hits `/api/setup/cron POST { action: 'install'|'remove' }`.
- Cron line writes the absolute `process.execPath` so the scheduled job works regardless of the user's PATH inside cron's minimal environment (a classic foot-gun avoided).

Full lifecycle verified: status read → install (`0 9 * * *` line written, crontab confirms) → status reports installed → remove → crontab clean → status reports clean. Smoke 10/10.

## 1.5.39 (2026-05-27)

### Dashboard — Problems card as the landing surface (Ahrefs-style "what's broken")
The biggest UX shift since MCP shipped. Opening the dashboard now greets the user with a unified Problems card at the very top of every project panel — same data backing the `list_problems` MCP tool, finally surfaced for humans too.

- **New `buildProblemsCard()`** renders Ahrefs-style: big counters (Critical / Warn / Info) using the v1.5.33 visual-brief `.vb-score-big` numerals, top 12 issues table with severity dots, category, fix-difficulty stars (1–5), and an expandable "Fix" disclosure per row showing the agent-friendly `fix_template`.
- Single source of truth: same `getProblems()` library function that powers `list_problems` MCP tool. Dashboard and AI agents see identical data; closing one closes both.
- "Showing top 12 of 190 — query the rest via MCP: `list_problems("carbium", limit=190)`" — makes the agent escape hatch visible from the dashboard itself.
- Empty state: "all clear" message when no problems pending.

### Dashboard — AI Citability card polished to brief spec
- Inline colors (`#4ade80`, `#facc15`, `#ff8c00`, `#ef4444`) swapped to brief signal tokens (`var(--signal-good)`, `var(--signal-warn)`, `var(--signal-bad)`). One color system, no drift.
- Score gradient aligned with `lib/problems.js` severity buckets: ≥60 good, 35–59 warn, <35 bad.
- New `.vb-pill` header chip with the "weakest signal" caption ("weakest: answer density") so the user sees the headline takeaway at a glance.
- Existing signal bars + page-score table preserved — minimal disruption, maximum polish.

**Verified live against carbium / risunouto / ukkometa:** 36 severity dots rendered across three Problems cards, 3 MCP-hint references, citability cards on each pro panel, no existing functionality broken. Smoke 10/10. HTML size unchanged (2.4MB).

Next: setup-wizard cron-entry installer (v1.5.40), then per-page polish for Site Watch timeline / Competitive Radar / Action Export modal.

## 1.5.38 (2026-05-23)

### Fix — LM Studio model count was always 0 (wrong endpoint + wrong parser)
The wizard showed `localhost:1234 LM Studio · 0 model(s) active` even when LM Studio had models loaded. Two bugs stacked:

1. We were hitting `/api/v1/models` (LM Studio's native endpoint), not `/v1/models` (the OpenAI-compatible one).
2. Even on the native endpoint, the response shape is `{ models: [{ key, loaded_instances }] }` — we were parsing it as `{ data: [{ id }] }` (OpenAI shape), so even when the call succeeded, the filter zeroed everything out.

Fix in `setup/checks.js`:
- Try `/v1/models` first (standard OpenAI-compat, listed under LM Studio's "OpenAI-compatible" Developer tab).
- Fall back to `/api/v1/models` if the OpenAI route is disabled in LM Studio settings.
- Parse both shapes: `data.data` (OpenAI) and `data.models` (LM Studio native). Identifier extracted via first-of `id | key | model | name`.

Verified against the user's live LM Studio (3 models surfaced correctly — Gemma 4 E2B, an uncensored variant, and an embedding model). Smoke 10/10.

## 1.5.37 (2026-05-23)

### Notify — native macOS / Linux notifications for pending problems
The "subtle nudge" delivery channel agreed in the v1.5.34 brainstorm. Users don't have to remember to open the dashboard; the OS reminds them when there's work to do.

- **New CLI:** `seo-intel notify [project]` — scans configured projects (or one if specified), fires a native notification per project with critical/warn/info problem counts. Cron-friendly: no interactive output, never blocks, never throws. Pass `--open` to also open the dashboard URL after notifying.
- **macOS:** uses built-in `osascript` (Notification Center). Glass sound fires when any project has critical issues; quiet otherwise. No third-party deps (no `terminal-notifier` etc).
- **Linux:** uses `notify-send` (libnotify, ships with GNOME/KDE/XFCE). Falls through to console if not installed.
- **Windows/unknown:** console-prints the notification so cron logs still capture it.
- **New library:** `lib/notify.js` exports `notify({ title, message, subtitle?, sound? })` + `openUrl(url)`. Reusable from any future module (e.g. a Site Watch hook firing notifications on regressions).

**Suggested cron entry** (macOS): `0 9 * * * cd /path/to/seo-intel && node cli.js notify` — fires at 9am every day for every project with pending issues.

**Verified live:** 4 notifications fired correctly during testing (carbium 190 warn · 51 info; dgents 11 warn · 1 info; risunouto 26 warn · 11 info; ukkometa 55 warn · 20 info). All four landed in macOS Notification Center.

## 1.5.36 (2026-05-23)

### Setup — LM Studio detection works for LAN hosts (fixes "unreachable" false negative)
The wizard's host-ping logic was gated on port number — only checked LM Studio if port was exactly 1234, only checked Ollama if anything else. That broke for any non-default setup. **Now probes both engines in parallel for every host** regardless of port.

- **`/api/setup/ping-ollama`** runs `checkOllamaRemote` and `checkLmStudio` in parallel via `Promise.all`. Whichever responds wins. Order: Ollama preferred when both respond (preserves existing behaviour for ambiguous setups).
- Success message now identifies the engine: *"Connected to LM Studio — 5 model(s) found"* vs *"Connected to Ollama — 3 model(s) found"*.
- Unreachable error returns a structured `hint` with three common causes (bind to 127.0.0.1 only, firewall, wrong port) — much more useful than the old "check IP, port, and that Ollama is running" message.
- Wizard surfaces the `hint` directly via HTML-escaped error text. No more misleading "Ollama is running on that machine" when the user is running LM Studio.

The "EXTRACTION HOSTS" section copy already mentioned both engines correctly — only the per-ping result message and the backend gating needed fixing. Existing localhost auto-detection (the green `localhost:1234 active` row in the screenshot) was unaffected.

## 1.5.35 (2026-05-22)

### MCP — `mark_problem_status` closes the Problems loop
Agents can now confirm fixes and dismiss problems they've handled. Without this tool, subjective problems (positioning, content gaps) would keep re-appearing in `list_problems` even after the agent had addressed them.

- **`mark_problem_status(problem_id, project, status, snooze_days?, agent_name?, note?)`** — **free tier**. Status: `fixed` | `wont_fix` | `snoozed`. Snoozed requires `snooze_days` (1-365). Re-marking the same problem_id updates the existing record.
- **`list_problems` gains `include_marked: boolean`** — by default marked problems are hidden; set true to audit what's been suppressed (each row gains a `status: 'active' | 'fixed' | 'wont_fix' | 'snoozed'` field).
- **`problem_counts` in `list_projects` honor marks** — when an agent marks 12 of 26 orphans as fixed, the nag immediately drops to 14. The "warm fuzzy" of clearing things.

Schema: idempotent `CREATE TABLE IF NOT EXISTS problem_status` migration in `getDb()`. Stores `problem_id` (matches `list_problems` output), project, status, marked_at, marked_by (e.g. `agent:claude-opus-4-7`), note, expires_at (for snoozes). Indexed by `(project, status)`.

Verified end-to-end: mark a real orphan → count drops 26→25 → re-list with `include_marked` reveals it with `status: 'fixed'`. Smoke 10/10. MCP surface: 15 tools.

## 1.5.34 (2026-05-22)

### MCP — Problems as the entry surface ("what should I fix?")
The single biggest UX shift in the agent flow. Two new touchpoints turn `list_projects` into a passive nag layer and `list_problems` into the canonical "fix-able findings" tool.

- **`list_problems(project, severity?, category?, limit?, max_fix_difficulty?)`** — severity-sorted, agent-fixable problem list. Every item returns `{id, severity, category, tier, title, description, affected_urls, evidence, fix_template, verification, first_seen, last_seen, fix_difficulty}`. The `fix_template` is the design point — it gives a coding agent a concrete next step (file/URL, what to change, how to verify).
  - **Free categories**: `tech` (HTTP 4xx/5xx), `indexability` (robots header conflicts), `links` (orphan pages), `schema` (missing structured data on substantive pages).
  - **Paid categories**: `citability` (low AEO scores from `citability_scores`), `content` / `keyword` / `positioning` (mapped from Intelligence Ledger).
  - Sorting: severity (critical → warn → info), then fix_difficulty (1=trivial → 5=deep work), then last_seen DESC.
- **`list_projects` now nags.** Every project response includes `problem_counts`, `stale_days`, and a `nag` string that flags critical/warn counts and stale crawls. Solo users see paid-tier counts; free users see free-tier counts only (no teasing). Example output: `risunouto: 26 warn · crawl 42d stale. Call list_problems('risunouto') to see them.`
- **New library: `lib/problems.js`** — `getProblems(db, project, opts)` + `getProblemCounts(db, project, opts)` are the unifying primitive. Six collectors today (4 free + 2 paid); future patches add more (decay targets, friction points, mark_problem_status, schema-vs-competitor diffs).

The agent loop this unlocks: `list_projects` → see the nag → `list_problems(project, severity='critical')` → fix the highest-leverage one → `run_crawl(project)` → re-call `list_problems` to verify it cleared. Closed loop, no dashboard required.

**MCP surface: 14 tools.** Next patches: `mark_problem_status` (v1.5.35) + native notification daemon (v1.5.36) + dashboard Problems tab as landing (v1.5.37).

## 1.5.33 (2026-05-19)

### Dashboard — visual brief foundation (intel-blue tokens + component utilities)
First step toward the v1.6 marketing-video polish. **Purely additive** — every existing dashboard card looks identical; new tokens and component classes are in place for subsequent patches to opt in page-by-page.

- **Intel-blue palette** (alongside existing gold/purple accents — never mixed in the same component):
  `--intel-blue: #3b82f6`, plus `--intel-blue-soft`, `--intel-blue-faint`, `--intel-blue-border`, `--intel-blue-glow`.
- **Signal palette** for citability / health scores:
  `--signal-good: #4ade80`, `--signal-warn: #f5c842`, `--signal-bad: #f47b5d`.
- **Surface aliases** under brief-friendly names: `--surface-page`, `--surface-card`, `--surface-off`, `--surface-border`.
- **`--font-mono` now defined** — previously referenced in 6 places but never declared, falling through to nothing. Now properly resolves to JetBrains Mono → SF Mono → Fira Code. Mono fields (version stamps, code snippets, numeric tables) instantly look sharper without any markup change.
- **Component utility classes** (opt-in, prefixed `.vb-` for visual-brief):
  - `.vb-pill` — blue chip with a glowing left dot, for section headers
  - `.vb-label-caps` — small-caps Inter label, 1.8px letter-spacing
  - `.vb-num-tabular` — `font-variant-numeric: tabular-nums` + JetBrains Mono for column alignment
  - `.vb-severity-dot.info / .warn / .crit` — Site Watch dot with sized glow per severity
  - `.vb-score-big.good / .warn / .bad` — Syne 800 hero numeric with color-matched text-shadow
  - `.vb-card` — sharp-corner card (0 radius), `0 24px 60px` shadow
  - `.vb-card-featured` — premium variant with blue gradient + glow shadow

Next: v1.5.34 polishes the Citability page to use these tokens. v1.5.35 adds the Action Export modal. UI polish lands per page; nothing breaks in between.

## 1.5.32 (2026-05-19)

### Docs — `skill/SKILL.md` rewritten for AI agent discovery
- Updated YAML frontmatter description: now leads with "Local SEO data layer for AI agents" and enumerates the 13 MCP tools by name so MCP hosts surface them when matching a user query.
- New top-level **"MCP Server — Native AI Agent Integration"** section right after install: full free / paid tool tables, three agent session patterns (free closed loop, Solo strategic loop, bulk firehose), and an explicit instruction about `export_intel.notice` so agents don't blind-ingest large responses.
- Header reframed: `OpenClaw-recommended` → `local SEO data layer for AI agents` with two consumer paths (MCP and CLI) called out. Free vs Solo tier is now explicit, with the Ahrefs price comparison front-and-center.
- Pipeline table extended: `seo-intel intel` CLI primitive + `npx seo-intel-mcp` stdio entry, both with the right tier gating.

Skill files at ukkometa.fi (`/seo-intel/llms.txt`, `llms-ctx.txt`, `skill.md`) inherit this on next site deploy per the publishing pipeline.

## 1.5.31 (2026-05-17)

### MCP — `export_intel` ships the full data layer to AI agents
The biggest gap closed: agents can now grab seo-intel's entire structured intelligence in a single call. Mirrors `seo-intel export --full <project>` as an MCP tool, with a sharp safety valve and an explicit "do not blind-ingest" notice.

- **`export_intel(project, tables?, max_rows_per_table?)`** — bulk JSON export. Free tables: `pages, keywords, headings, links, technical, sitemap_urls`. Paid (Solo) tables: `extractions, analyses, page_schemas, citability_scores, insights`. Per-table row cap (default 1000, max 50000) so big projects can't OOM Node on `JSON.stringify`.
- **The notice field is the design point.** Every response includes a top-level `notice` with `level: important|critical`, token estimate, byte size, and a clear instruction set: *"🛑 DO NOT INGEST THIS RESPONSE WHOLESALE. (1) write to file and query with jq/sqlite-utils, (2) use get_intel(for=audit|blog|competitor) for digests, (3) for pre-parsed analysis upgrade to Solo."* Free users see the list of paid tables they're missing + the Solo tool names that return digests instead of raw rows.
- Truncation is first-class: `counts: { pages: { total: 3422, returned: 1000, truncated: true } }`. Notice flips to `critical` whenever any table truncates, with the explicit "re-call with `max_rows_per_table: <N>` or `tables: ['specific_one']`" guidance.
- Verified: carbium full free export = 1.2 MB / 314k tokens with 6 tables truncated — still fits the safety valve, won't crash Node. Free-tier `analyses` request → clean paid gate. Small slices (e.g. `tables: ['technical']` on risunouto) → tiny notice, no truncation.

**The strategy this lands:** free tier offers the firehose with explicit guardrails ("hiccup with tokens or pay €20"). Paid tools (`run_citability_audit`, `get_competitor_positioning`, `prescore_draft`, `draft_blog_prompt`, `get_intel(for=audit|blog|competitor)`) return *digested, AI-ready* output — the value-add for Solo subscribers vs raw-data parsing on the client side.

**MCP surface: 13 tools total** — 9 free (including export_intel for free-table subset) + 5 paid (including export_intel for paid tables).

## 1.5.30 (2026-05-17)

### MCP — paid analysis tools (the full Solo surface for AI agents)
Solo subscribers can now reach the full analysis layer from any MCP host, not just the dashboard. Four new tools, all paid, all wrap existing `analyses/*` modules — same library-first pattern.

- **`run_citability_audit(project, include_competitors?)`** — Run AEO scoring across all crawled pages (6 signals: entity authority, structured claims, answer density, Q&A proximity, freshness, schema coverage). Persists scores to `citability_scores` and upserts `citability_gap` insights into the ledger. Pure function — fast, no LLM calls. Returns target/competitor page counts, average score, top 20 low-score pages.
- **`get_competitor_positioning(project)`** — Latest positioning analysis (from analyze runs or agent ingests) + per-competitor crawl stats (page counts, keyword counts, last crawl). The strategic narrative + the raw coverage in one envelope.
- **`prescore_draft(draft_md)`** — Pre-publish AEO scorer for agent-written content. Same scorer the dashboard uses; takes markdown (frontmatter-aware) and returns 0–100 score, tier, signal breakdown, AI intents. Includes revision hints for sub-60 drafts. Pair with `draft_blog_prompt` for a write→score→revise loop.
- **`draft_blog_prompt(project, topic?, lang?, content_type?)`** — Assemble an AEO-aware prompt seeded with the project's keyword gaps, citability gaps, entities, brand voice, and competitor heading patterns. The agent's own flagship LLM (Opus 4.7 / GPT-4o / Gemini) writes the draft. Supports `en` and `fi`. Topic optional — if omitted, prompt asks the LLM to pick the highest-leverage topic from gap data.

**MCP surface now:** 12 tools total — 8 free (read raw data, trigger crawls, persist findings) + 4 paid (`get_intel` audit/blog/competitor slices, `run_citability_audit`, `get_competitor_positioning`, `prescore_draft`, `draft_blog_prompt`). Paid tools share a unified gate message that surfaces the Ahrefs/Semrush price comparison.

A Solo agent session now looks like: `run_citability_audit` → `get_competitor_positioning` → `draft_blog_prompt(topic)` → agent's LLM writes the draft → `prescore_draft(output)` → revise if < 60 → `ingest_insight` to persist the gap that motivated the draft. Closed loop, all via MCP, no dashboard required.

### Deferred
- `run_gap_intel` (Ollama-based, long-running) — deferred to v1.5.31 where it'll use the detached-spawn pattern from `run_crawl`.

## 1.5.29 (2026-05-17)

### MCP — `ingest_insight` closes the loop (agents become collaborators, not consumers)
The MCP server now accepts write-back. An agent can read your raw data, do its own analysis with its own flagship LLM, and persist findings into the Intelligence Ledger — surviving across sessions, surfacing in the dashboard, deduplicating against future runs.

- **`ingest_insight(project, type, data, agent_name?)`** — **free tier**. The agent's LLM did the analysis; we just provide storage. Allowed types mirror what `analyze` writes: `keyword_gap`, `long_tail`, `quick_win`, `new_page`, `content_gap`, `technical_gap`, `positioning`.
- **Dedup contract**: same `(project, type, fingerprint)` returns the existing row with `deduped: true` and bumps `last_seen` — no duplicate accumulation across sessions.
- **Provenance**: source is stored as `agent:<name>` (e.g. `agent:claude-opus-4-7`) when `agent_name` is supplied, else just `agent`. Also stamped into the `data` JSON blob as `_source` for downstream consumers that only read `data`.
- **Schema**: idempotent `ALTER TABLE insights ADD COLUMN source TEXT DEFAULT 'cli'` — existing rows backfill to `'cli'`; analyze-time writes stay as `'cli'`; agent writes flip to `'agent:*'`. Safe on existing DBs.

### Logo
- Updated product logo to the sharp / soft-corners v1 variant. Size dropped 1.46 MB → 953 KB. Dashboard favicon + npm package both pick up the new asset.

## 1.5.28 (2026-05-17)

### MCP — agents can now trigger crawls and watch progress
The MCP server gains its first **active** tools — agents move from read-only to actually doing work on the user's machine.

- **`run_crawl(project, stealth?, max_pages?)`** — spawn a crawl as a detached subprocess. Returns immediately with `{ started, pid, command, hint }`. Free tier — crawl page limits still apply (Solo unlocks unlimited). Refuses to start if any seo-intel job is already running (conflict guard mirrors the existing HTTP `/api/crawl` behaviour).
- **`get_crawl_status()`** — read the most recent job's progress: status (`running` / `completed` / `crashed` / `stopped` / `idle`), command, project, pid, timestamps. PID liveness is verified — a "running" job whose process died gets re-tagged as `crashed`.

A natural session now looks like: agent calls `run_crawl(carbium)` → polls `get_crawl_status()` every minute → once `completed`, calls `get_intel(carbium, for=raw)` and `get_pages(carbium)` to see new data. Free tier, end to end.

### Internal — shared progress reader
`server.js` and `mcp/server.js` now both read job state from `lib/progress.js` (the canonical implementation, with PID liveness detection). Eliminates a duplicate `readProgress()` and ensures any future progress-file schema changes propagate automatically.

## 1.5.27 (2026-05-16)

### MCP — three new free-tier read tools
The MCP server (`seo-intel-mcp`) now exposes individual records, not just summaries. AI agents can drill from inventory into actual pages, keywords, and heading structures without leaving the agent chat.

- **`get_pages(project, role?, limit?, offset?)`** — paginated page list with url, title, word count, status, click depth, and domain role. Filterable by role (target / owned / competitor). Returns total count for pagination math.
- **`list_keywords(project, domain?, limit?)`** — top extracted keywords grouped by domain + location (title / h1 / h2 / meta / body). Use to surface what each site is targeting before running gap analysis.
- **`get_headings(project, url, limit?)`** — heading structure (H1–H6) for a specific page. Returns ordered `{ level, text }` list. Useful for content-architecture comparisons between target and competitor pages.

All three are **free tier** — no license required. Pairs naturally with the existing `list_projects` and `get_intel(raw)` to give AI agents a complete free-tier read surface: list projects → inspect inventory → drill into pages → read headings → analyze with the agent's own flagship LLM.

Errors are returned as proper MCP `isError: true` responses with helpful guidance (e.g. `get_headings` on an unknown URL points the agent at `get_pages`).

## 1.5.26 (2026-05-16)

### New — MCP server (`seo-intel-mcp`)
- SEO Intel now ships a Model Context Protocol server. Any MCP-capable AI host (Claude Code, Cursor, Cline, Continue, Zed) can call seo-intel's local SQLite intelligence as native tools — no API keys to manage, no remote servers to host, all data stays on your machine.
- Install for Claude Code: `claude mcp add seo-intel "npx seo-intel-mcp"`
- Stdio transport — the host spawns the server as a subprocess; zero infrastructure.
- Tools shipped in this release:
  - `list_projects` (**free**) — every configured project on this machine + crawled page count
  - `get_intel(project, for?)` — wraps `seo-intel intel`. `for=raw` is free; `for=audit|blog|competitor` require an SEO Intel Solo license. When unlicensed, returns a clean MCP error with the upgrade message instead of silent failure.
- Both tools return structured JSON the agent's LLM can chain — e.g. an agent can call `list_projects` then `get_intel(project=X, for=raw)` and analyse the raw inventory with its own flagship model, no extra prompting needed.
- New dependency: `@modelcontextprotocol/sdk ^1.29.0`.

## 1.5.25 (2026-05-16)

### New — `seo-intel intel <project>` — canonical agent-facing entry point
- Returns structured project intelligence as JSON or markdown — the single source of truth that upcoming MCP server, dashboard, and prompt-copy modal will all wrap (one function, four surfaces).
- Slices:
  - `--for=raw` (**free**) — page/keyword/heading/schema/sitemap inventory per domain. Pipe into your own AI agent for self-service analysis.
  - `--for=audit` (paid) — citability scores + active insights ledger
  - `--for=blog` (paid) — keyword gaps + long tails + drafting hints
  - `--for=competitor` (paid) — competitor summary + keyword matrix + positioning
- `--format=json` for agents; `--format=md` for humans / agent context windows
- Paid slices use the existing `requirePro()` gate — free users see a standard upgrade message; paid users get the data.
- New library: `lib/intel.js` exports `getIntel(db, project, opts)` + `intelToMarkdown(envelope)` for reuse from any surface.

## 1.5.24 (2026-05-16)

### Dashboard — projects with owned subdomains + sitemap data no longer vanish
- Fixed: clicking **Analyse** (or any dashboard refresh) made projects with crawled sitemaps disappear from the panel list. The render-time "merge owned subdomains into target" pass deleted `domains` rows without first clearing the new `sitemap_urls` FK, hit `FOREIGN KEY constraint failed`, and the project was silently dropped from the rendered HTML.
- The merge now clears `sitemap_urls` for owned subdomains inside the savepoint (rollback at end of render still restores everything — on-disk data is never mutated).
- Wrapped the merge in try/catch so the savepoint always releases — future tables that add a `domain_id` FK can't poison subsequent renders.
- Fixed: `getSchemaBreakdown` crashed on extractions whose `schema_types` JSON contained a nested array (e.g. `[..., ["SoftwareApplication","WebAPI"], ...]`). Now flattens one level and skips non-string entries instead of throwing.

## 1.5.23 (2026-04-23)

### Technical Audit — extended-data checks
- New `seo-intel tech-audit <project>` command — runs technical SEO validation off the crawl DB
- Findings: title length, meta description length, noindex detection (meta + `X-Robots-Tag`), redirect chains, indexable-but-not-in-sitemap, redirect-target cross-reference
- `--head` pass runs bounded-concurrency HEAD checks against sitemap URLs (flags 3XX / 4XX)
- Gated under the `extended-data` banner — same tier surface as other audit extensions

### Crawler — new signal capture
- Captures final URL after redirects (`page.url()`)
- Walks the Playwright redirect chain and persists it as JSON
- Reads `X-Robots-Tag` response header (no-index detection now covers meta **and** header)
- Sitemap URLs discovered during crawl are persisted to a new `sitemap_urls` table

### Schema
- `pages` table gains `final_url`, `redirect_chain`, `x_robots_tag` (additive `ALTER TABLE`, safe on existing DBs)
- New `sitemap_urls` table for the HEAD-check inventory pass

### Accumulated since last changelog (1.5.3–1.5.22)
- LM Studio extraction backend + auto-discovery
- Scan command auto-resolves `www` when bare domain is unreachable
- Intelligence modules: intent scores, schema impact, rich-result probability
- Nav-link detection for external sites + missing-www redirect warning
- Solo audit prompt rewrite — no more hallucinated competitors
- Scan/serve/dashboard resilience fixes

## 1.5.2 (2026-04-11)

### Unified Export
- Merged dev/content/ai-pipeline profiles into a single unified export
- One file, all actionable sections: scorecard → fixes → content strategy → reference
- Removed profile picker — just choose format (MD/JSON/CSV/ZIP) and download
- Cleaner filenames: `carbium-2026-04-11.md` instead of `carbium-dev-2026-04-11.md`

## 1.5.1 (2026-04-11)

### Setup Wizard
- Fixed Playwright detection on macOS — now checks correct browser cache paths instead of legacy node_modules location
- Added persistent "Open Dashboard" link in wizard header, visible on all setup steps
- Renamed floating helper card to "Agentic Installations" with extended per-runtime setup prompts
- Cloud model cards now show live connection status (Connected via API key or OpenClaw gateway)
- OpenClaw gateway model detection with authenticated `/v1/models` query

### Extraction: LAN host model fix
- Fixed LAN/fallback hosts checking for wrong model (used stale `OLLAMA_FALLBACK_MODEL` instead of project-selected model)
- All Ollama hosts now use the project's configured extraction model consistently
- Added `OLLAMA_HOSTS` support — comma-separated LAN hosts from setup wizard are picked up by extractor

### Dashboard
- Stealth toggle moved next to Crawl button (only affects crawl, not extract)
- Analysis buttons (Analyze, Brief, Keywords, Templates) get subtle blue accent border
- Visual separator between action and intelligence command groups

## 1.5.0 (2026-04-10)

### Export: dashboard data, not raw DB dumps
- **Complete rewrite** of export endpoint — now exports the same processed data the dashboard shows
- Dev export: technical scorecard, quick wins, technical gaps, internal link stats, watch alerts
- Content export: keyword gaps, long-tails, new pages, content gaps, positioning, citability issues
- AI Pipeline: all actionable sections combined in structured JSON
- ~14 KB dev export instead of ~200 KB of competitor bloat
- No more raw link/heading/schema/keyword dumps — every item is an action

## 1.4.9 (2026-04-10)

### Security
- Fixed arbitrary file write via `--out` query param in dashboard terminal API — write paths now server-controlled only
- Fixed path traversal in froggo config loader — project names validated to `[a-z0-9_-]`
- Added project name validation to export and terminal API endpoints

### URL Normalization
- Pages are now normalized before storage: fragments stripped (`/#pricing` → `/`), `index.html` collapsed
- Internal link targets also normalized for consistent orphan/link analysis
- Re-crawl to clean up existing fragment duplicates in your database

## 1.4.8 (2026-04-10)

### Export: own site only, zero competitor bloat
- ALL profile sections now filter to own site (target/owned) — no competitor pages, links, headings, or AEO scores
- Keywords export shows gap summary only: keywords competitors use that you don't, with who uses them
- AEO export shows only low-scoring own pages (<60) that need improvement
- Technical export was already own-site; removed the AI pipeline exception that bypassed filtering

## 1.4.7 (2026-04-09)

### Export: profiles are actions only
- Removed schemas from all export profiles — pure inventory, not actionable
- "No schema" issues already surfaced in technical section
- Raw Full Export (ZIP) still includes everything for data access

## 1.4.6 (2026-04-09)

### Export: rich actionable content
- Insights export now renders type-specific tables (quick wins show issue + fix + impact, keyword gaps show coverage, etc.)
- Schema markup export scoped to own site only — no competitor schema dumps
- SKILL.md updated with export profiles documentation

## 1.4.5 (2026-04-09)

### Export: actionable summaries only
- Technical export: per-page issue summary (own site only) — lists specific problems per URL
- Links export: per-page link issue summary (own site only) — orphan pages, missing anchors, excessive external links
- No more raw data dumps in profile exports — every row is an action item

## 1.4.4 (2026-04-08)

### Export Profiles
- New profile-based export: Developer, Content, and AI Pipeline profiles
- Each profile filters to actionable data only — no raw database dumps
- Developer profile: technical issues, heading problems (own site only), orphan links, schema gaps
- Content profile: keyword gaps, long-tail opportunities, citability issues, content gaps
- AI Pipeline profile: structured JSON with all actionable sections for LLM consumption
- Heading export collapsed to per-page issue summaries (missing H1, duplicate H1, skipped levels)
- Empty sections automatically skipped in exports
- Profile picker UI in dashboard sidebar with format selector (MD, JSON, CSV, ZIP)

## 1.4.3 (2026-04-07)

### Dashboard: Export & Download
- Per-card download buttons (Markdown, JSON, CSV) on every dashboard card
- "Download All Reports (ZIP)" in export sidebar
- New `/api/export/download` endpoint with section filtering

### Improvements
- GSC data loader picks most recently modified folder (fixes stale folder selection)
- Report filenames use `YYYY-MM-DD` dates instead of Unix timestamps
- Setup wizard: multi-host Ollama support (`OLLAMA_HOSTS` env var)
- Skill file and Agent Guide updated with `watch`, `blog-draft`, and export features

### Cleanup
- Removed deprecated agentic setup banner from wizard
- Consolidated Agent Guide into `skill/` directory

## 1.4.2 (2026-04-05)

### New Feature: Site Watch
- `seo-intel watch <project>` — detect changes between crawl runs and track site health
- Health Score (0-100) based on page errors, missing titles, missing H1s
- Diff engine detects 10 event types: new/removed pages, status changes, title/H1/meta changes, word count shifts, indexability flips, content updates
- Events classified by severity: critical, warning, notice — with trend arrows
- Auto-runs after every crawl with a one-liner summary
- Dashboard card: health score gauge, severity counts with deltas, "What's New" event table
- Significant changes (critical/warning) feed into Intelligence Ledger as `site_watch` insights
- Available via CLI, dashboard terminal, and froggo.js API
- Free tier — no license required

## 1.4.1 (2026-04-03)

### Fixes
- **CLI JSON output** — all 11 commands now produce clean JSON with zero chalk/ANSI leakage
- **Brief `--format json`** — full rich data (keyword gaps, schema gaps, actions) instead of lean subset
- **Templates `--format json`** — suppressed chalk header and log output in JSON mode
- **JS-Delta `--format json`** — suppressed per-page progress chalk in JSON mode

### Agent Integration
- Model selection hints (`modelHint`, `modelNote`) on extract, gap-intel, blog-draft capabilities
- AGENT_GUIDE.md — added Model Selection Guidance table (light-local vs cloud-medium per phase)
- GitHub Releases now auto-created on tag push via CI

## 1.4.0 (2026-04-03)

### New Feature: Gap Intelligence
- `seo-intel gap-intel <project>` — topic/content gap analysis against competitors
- Extracts topics from your pages and competitor pages via Ollama
- Fuzzy set comparison identifies coverage gaps with substring matching
- LLM-powered prioritisation ranks gaps by traffic potential and difficulty
- Options: `--vs <domains>`, `--type docs|blog|landing|all`, `--limit <n>`, `--raw`, `--format`, `--out`
- Available from dashboard terminal and CLI (Pro feature)

### New Default: Gemma 4 Models
- **Gemma 4 e4b** is now the default extraction model (was Qwen 3 4B)
- Four extraction tiers: e2b (budget, 46 t/s), e4b (balanced, 23 t/s), 26b (quality), 31b (power)
- Two analysis tiers: 26b (recommended 11GB+ VRAM), 31b (16GB+ VRAM)
- Qwen models remain fully supported as alternatives
- Setup wizard, model recommendations, and VRAM tiers updated for Gemma 4

### Agent-Ready JSON Output
- All 11 analysis commands support `--format json` for clean, parseable output
- JSON output is chalk-free — no ANSI escape codes mixed into structured data
- Commands: shallow, decay, headings-audit, orphans, entities, schemas, friction, brief, velocity, templates, js-delta

### Programmatic API (`seo-intel/froggo`)
- Unified agent runner: `run(command, project, opts)` returns `{ ok, command, project, timestamp, data }`
- 18 capabilities with machine-readable manifest (inputs, outputs, dependencies, tier)
- Pipeline dependency graph for orchestration
- Model selection hints per capability (light-local vs cloud-medium)
- Deep imports: `seo-intel/aeo`, `seo-intel/crawler`, `seo-intel/db`, etc.
- Agent Guide (`AGENT_GUIDE.md`) with orchestration patterns and model guidance

### Server
- Added `gap-intel` to terminal command whitelist
- Forward `--vs`, `--type`, `--limit`, `--raw`, `--out` params from dashboard to CLI

## 1.3.1 (2026-04-02)

### Fixes
- **AI Citability Audit** now renders output in dashboard export viewer (was showing "No output")
- AEO command accepts `--format markdown|json|brief` for structured output
- Dashboard export viewer captures stderr — command errors are now visible instead of silent

### CI
- Added job-level timeout (15 min) — prevents 6-hour runaway jobs
- Cross-platform path handling — Windows CI no longer fails on backslash paths
- Playwright auto-installed for mock crawl test
- Step-level timeouts on crawl, setup wizard, and server tests

## 1.3.0 (2026-04-01)

### New Feature: AEO Blog Draft Generator
- `seo-intel blog-draft <project>` — generate AEO-optimised blog post drafts from Intelligence Ledger data
- Gathers keyword gaps, long-tails, citability insights, entities, and top citable pages
- Builds structured prompt with 10 AEO signal rules for maximum AI citability
- Pre-scores generated draft against AEO signals before publishing
- Options: `--topic`, `--lang en|fi`, `--model gemini|claude|gpt|deepseek`, `--save`
- Pro feature gated via Lemon Squeezy license

### Dashboard
- New "Create" section in export sidebar with interactive draft generator
- "Create a Draft" dropdown: select type (Blog Post / Documentation), topic, language, then generate
- "AI Citability Audit" button added to export sidebar — run AEO from dashboard
- Both `aeo` and `blog-draft` commands now available via dashboard terminal

### Server
- Added `aeo` and `blog-draft` to terminal command whitelist
- Forward `--topic`, `--lang`, `--model`, `--save` params from dashboard to CLI

## 1.2.6 (2026-03-31)

### Critical Fix
- **Ship analysis, extraction, and AEO modules in npm package** — these were gitignored as "proprietary" from the Froggo era but are required for `extract`, `analyze`, `aeo`, `templates`, and dashboard generation
- npm users can now run the full pipeline without missing module errors
- Files added to git: `analyses/aeo/`, `analyses/templates/`, `analysis/`, `extractor/`
- Removed stale "NOT shipped in free npm package" comment from cli.js
- Deleted local `froggo-package/` directory

## 1.2.5 (2026-03-31)

### Skill / OpenClaw
- SKILL.md updated for v1.2 — added AEO, Keywords, Intelligence Ledger, all analysis commands
- Added AEO workflow section with citability signals and AI query intent docs
- Added DB query examples for citability + keyword cross-analysis
- Fixed hardcoded DB path to relative `./seo-intel.db`
- Removed stale froggo references from description

### Fixes
- Fix wizard upgrade URLs — all now point to `ukkometa.fi/en/seo-intel/` (was missing `/en/`)

## 1.2.4 (2026-03-31)

### Fixes
- Fix favicon serving — explicit `Content-Type: image/png` header prevents browser showing cached favicon from crawled sites
- Favicon link tag now cache-busts on dashboard regeneration

## 1.2.3 (2026-03-28)

### Dashboard
- Remove redundant Crawl/Extract buttons from status bar — terminal already has them
- Status bar now shows only Stop, Restart, and Stealth toggle (cleaner UI)
- Fix stealth toggle scoping in multi-project dashboard — each project panel reads its own toggle
- Stop button now clears crashed processes (dead PIDs) instead of showing stale "running" state

## 1.2.0 (2026-03-28)

### AEO — AI Citability Audit (new feature)
- **New command: `seo-intel aeo <project>`** (alias: `citability`) — score every page for how well AI assistants can cite it
- Per-page citability score (0-100) computed from 6 signals: entity authority, structured claims, answer density, Q&A proximity, freshness, schema coverage
- AI Query Intent classification per page: synthesis, decision support, implementation, exploration, validation
- Tier breakdown: excellent (75+), good (55-74), needs work (35-54), poor (<35)
- Signal strength analysis — identifies your weakest citability signals site-wide
- Compares target vs competitor citability scores with delta
- Low-scoring pages automatically feed into Intelligence Ledger as `citability_gap` insights
- Dashboard: new "AI Citability Audit" card with stat bar, signal strength bars, and page score table
- Runs on existing crawl data — zero new network calls, zero Ollama required
- `--target-only` flag to skip competitor scoring
- `--save` flag to export `.md` report

## 1.1.12 (2026-03-28)

### Intelligence Ledger
- Analysis insights now **accumulate across runs** instead of showing only the latest
- New `insights` table with fingerprint-based dedup — re-running `analyze` adds new ideas without losing old ones
- Dashboard shows all active insights: 65 long-tails, 36 keyword gaps, 23 content gaps (vs 4 from latest-only)
- Done/dismiss buttons on every insight card — mark fixes as done, dismiss irrelevant suggestions
- `POST /api/insights/:id/status` endpoint for status toggling (active/done/dismissed)
- Keywords Inventor also persists to Intelligence Ledger via `keywords --save`

### Improvements
- Prompt and raw output files now save as `.md` with YAML frontmatter (Obsidian-compatible)
- Long-tail Opportunities moved to Research section where it belongs
- Migrated all existing prompt `.txt` files to `.md` with frontmatter

## 1.1.11 (2026-03-27)

### Fixes
- Extraction now preflights Ollama hosts at run start and only uses live hosts during crawl/extract
- Dead fallback hosts no longer poison the run or trigger noisy repeated circuit-breaker fallback spam
- Degraded mode messaging is clearer and only activates when no live extraction host remains
- Extractor timeout errors now include host/model/timeout context

## 1.1.10 (2026-03-27)

### Security
- Fix SSRF: llms.txt URLs now respect robots.txt before enqueue (crawler/index.js)

### Fixes
- SQL injection audit complete — all queries use parameterised statements (no changes needed)

### Testing
- Mock crawl test passes end-to-end: crawls http://localhost:19876, stores 7 pages in SQLite
- CI: Ubuntu job now runs mock crawl test after smoke checks
- Fixed mock-crawl-test.js: server binds to 127.0.0.1, CLI resolved from install root, DB assertions corrected

## 1.1.9 (2026-03-27)

### Security
- Fix shell injection risk in Gemini CLI integration (execSync → spawnSync + stdin)
- Fix SSRF vector in llms.txt URL processing (hostname validation)
- Fix SSRF: llms.txt URLs now respect robots.txt before enqueue
- Set license cache file permissions to 0600 (owner-only)
- SQL injection audit — all queries verified to use parameterised statements

### Fixes
- Crawler no longer upgrades http://localhost to https (fixes local/mock testing)
- Updater cache moved to ~/.seo-intel/ (fixes permission errors on Linux global install)
- Clear actionable error when Gemini times out and OpenClaw gateway is down
- Project name passed to error context for timeout messages

### Improvements
- Defensive logging when license variant name is unrecognised
- Setup wizard: Cloud Analysis column (gemini-3.1-pro, claude-sonnet-4-6, claude-opus-4-6, gpt-5.4, deepseek-r1) with API key input
- Setup wizard: Agentic Setup picker — OpenClaw, Claude Code, Codex CLI, Perplexity with tailored copy-paste prompts
- Setup wizard: Step 2 expanded to 1100px, OpenClaw as floating sidebar

## 1.1.7 (2026-03-26)

### New
- **Programmatic Template Intelligence** (`seo-intel templates <project>`) — detect URL pattern groups (e.g. `/token/*`, `/blog/*`), stealth-crawl samples, overlay GSC data, and score each group with keep/noindex/improve verdicts
- **Stale domain auto-pruning** — domains removed from config are automatically cleaned from DB on next crawl
- **Manual prune** — `seo-intel competitors <project> --prune` to clean stale DB entries on demand
- **Full body text storage** — crawler stores full page content in DB for richer offline extraction

### Improvements
- **Background crawl/extract** — long-running jobs survive browser tab close
- **Dashboard terminal** — stealth flag visible, stop button works properly, status bar syncs
- **Templates button** added to dashboard terminal panel
- **Dashboard refresh** — crawl and analyze always regenerate full multi-project dashboard
- **Config remove = DB remove** — `--remove` and `--remove-owned` auto-prune matching DB data

### Fixes
- SSE disconnect no longer kills crawl/extract processes
- Terminal command display shows `--stealth` flag when enabled

## 1.1.6 (2026-03-24)

- Stop button for crawl/extract jobs in dashboard
- Stealth toggle sync between status bar and terminal
- Extraction status bar layout improvements (CSS grid)
- EADDRINUSE recovery — server opens existing dashboard instead of crashing

## 1.1.5 (2026-03-21)

- Update checker, job stop API, background analyze
- LAN Ollama host support with fallback
- `html` CLI command, wizard UX improvements
