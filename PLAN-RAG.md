# Ask the vendor: a RAG assistant inside Desserted

Status (2026-12-04): **built on branch `rag-vendor`, running with real models locally, nothing deployed.**
- `npm test`: 57/57 pass.
- The Ask tab works in mock mode (`/?mock`).
- The local runner uses real OpenAI and Sarvam models, with the keys in `.env`.
- Nothing goes to the live database, Supabase functions or Render until you say "deploy".

## Runtime monitoring (live traffic, no reference answers)

**Live dashboard:** https://sugar-tracker-ki0k.onrender.com/monitor.html shows real player questions from the
`rag_traces` table through the `rag-dashboard` Edge Function. It asks for `RAG_EVAL_SECRET`; without it the
function returns 403. The secret stays in that browser tab only (sessionStorage), and player user ids are never sent.

**Local dashboard** (your own test questions): start it with `npm run rag:serve`, then open:
- the app at http://localhost:5173/?mock and go to Chat → **Ask 🍨**
- the dashboard at http://localhost:5173/local-rag/monitor

Options: `--pipeline v3`, `--provider sarvam`, `--sample 1`, `--guard all`, `--guard-min 0.7`.

| When | Check | Cost | Where it shows |
|---|---|---|---|
| Every question, before generating | **Retrieval gate**: best cosine below `min-sim` → refuse, no LLM call | free | `refused: threshold`, Knowledge gaps |
| Every answer | **Groundedness**: share of factual sentences citing a real `[n]`, plus invalid citations | free | 🔍 line, "Cited" column |
| Every answer | **Answer relevance**: cosine(question, answer) | 1 embedding | 🔍 line, "Relev." column |
| Before the player sees it, high-risk only | **Inline faithfulness guardrail**. Runs when the answer cites `health-basics`, or cites nothing while health chunks are in the context. Below 0.8 → the draft is blocked and the source is **quoted word for word** instead | 1 judge call | "Guard" column, "blocked by guardrail" |
| After the reply, sampled (50% locally, 10% in production) + every 👎 | **Background judge**: faithfulness + reference-free context precision (the judge decides which chunks were relevant) | 1–2 judge calls | "Faith." and "Ctx P" columns |
| When the player acts | **👍/👎** with a one-tap reason | free | Feedback tile, flagged list |
| Dashboard | Averages, p50/p95 latency, tokens, **alerts** on thresholds, by-version table, flagged answers, knowledge gaps, **export flagged → `rag-eval/golden-candidates.json`** | — | `/local-rag/monitor` |

Not possible at runtime: **context recall, correctness, ROUGE**. They need the right answer, so they stay in `rag:eval`.

Traces are stored in `rag-eval/traces.jsonl` (append-only events, git-ignored). In Supabase they go in `rag_traces`, which now has the runtime columns, plus:
- the `rag_feedback()` function
- the `rag_daily` view
- the `rag-monitor` function, scheduled hourly with pg_cron; the SQL is at the end of `rag.sql`

Found by the first live test, and fixed:
1. **Guardrail false positive.** A correct insulin answer scored 2/3 = 0.67 because the judge rejected a paraphrase. Fixes:
   - The judge prompt now accepts direct rephrasing.
   - A blocked draft now falls back to quoting the source, not a generic refusal.

   Lesson: with only 2–3 claims, one disagreement moves the score by a third, so calibrate `guardMin` on real traces.
2. **Citation placement broke groundedness.** Models write "… failure. [1]" and "… disguise. [1] If you're …". The sentence splitter now attaches those citations to the right sentence.
3. **High-risk detection looked at the whole context.** That over-triggered: a honey answer was guarded because a health chunk was ranked 5th. It now uses what the answer cites.

## Try it locally (no deploy needed)

```
npm run rag:ask -- "Is maltodextrin sugar?"                          # watch every stage
npm run rag:ask -- "and honey?" --history "Does jaggery count?" --pipeline v3
npm run rag:ask -- "kya gur khane se sugar day maana jayega?" --pipeline v3 --provider sarvam
npm run rag:ask -- "Is maltodextrin sugar?" --pipeline v4 --judge --show-prompt
npm run rag:eval:local -- --retrieve-only --k 1,3,5,8                # free top-k sweep
npm run rag:eval:local -- --pipeline v1,v2,v3,v4 --judge --judge-model gpt-5.4-mini
```

The local runner (`scripts/rag-local.mjs`) runs the **same pipeline code** as the Edge Function (`_shared/rag-pipeline.js`). Only the hosted parts are swapped:

| Part | Local stand-in | Hosted (Supabase) |
|---|---|---|
| Embeddings | OpenAI `text-embedding-3-small` (cached in `rag-eval/.local-index.json`) | gte-small |
| Vector search | in-memory cosine | pgvector |
| Keyword search | BM25 | Postgres full-text |

Models (cheap ones, checked against both APIs on 2026-12-04):
- **OpenAI** `gpt-5.4-nano` with reasoning off. This is the default.
- **Sarvam** `sarvam-105b` with reasoning off, via `--provider sarvam`. `sarvam-m` and `sarvam-30b` are deprecated.
- **Judge:** `gpt-5.4-mini`.

## Results: first real run (local, 28 golden questions, k=5, 2026-12-04)

| Pipeline | P@5 | Context precision | Recall | MRR | Follow-up recall | Faithfulness | ROUGE-L | Latency |
|---|---|---|---|---|---|---|---|---|
| v1 vector | 0.22 | 0.83 | 0.94 | 0.86 | 0.50 | 0.93 | 0.41 | 2.8 s |
| v2 + BM25 / RRF | 0.22 | 0.88 | 0.92 | 0.89 | 0.50 | 0.87 | 0.37 | 2.3 s |
| v3 + rewrite | 0.22 | 0.93 | 0.92 | 0.94 | **1.00** | 0.91 | 0.38 | 4.1 s |
| v4 + re-rank | **0.35** | **0.97** | **1.00** | **0.98** | 1.00 | 0.90 | 0.39 | 4.9 s |

Every version answered every in-scope question and refused all 3 out-of-scope ones. Top-k sweep with v1, retrieval only:

| k | Precision | Recall |
|---|---|---|
| 1 | 0.80 | 0.70 |
| 3 | 0.32 | 0.82 |
| 5 | 0.22 | 0.94 |
| 8 | 0.14 | 0.94 |

What it teaches:
1. **Top-k trades precision for recall**, exactly as in the study notes.
2. **The rewrite stage fixes follow-ups** ("and honey?") and **Hindi questions**: the jaggery chunk moved from outside the top 5 to #1, at cosine 0.674.
3. **Re-ranking lifts precision and keeps recall.** It costs one more LLM call and about 0.8 s.
4. **Hybrid search adds little on a small, clean knowledge base** with a good embedding model. It pays off on bigger, messier corpora with codes and IDs.
5. **ROUGE-L stays around 0.4 even for good answers.** Lexical overlap undervalues paraphrase, so faithfulness is the better signal here.
6. **The similarity threshold depends on the pipeline:**
   - With a single query (v1): in-scope ≥ 0.42 and out-of-scope ≤ 0.25, so 0.33 works.
   - With rewrites (v4): off-topic questions reach 0.53, because rewritten variants drift towards the guide's vocabulary.

   The prompt's "I don't know" rule is the second safety net.

Token use for the whole v1–v4 run with the judge:
- `gpt-5.4-nano`: about 118k tokens in and 11k out.
- `gpt-5.4-mini`: about 51k in and 9k out.

That's a few cents; check the OpenAI usage page for the exact cost.

## What it is

A third chat tab, **Ask 🍨**. Players ask the vendor about hidden sugars, food labels, sweeteners, cravings and
how the app works. The vendor answers only from `knowledge/*.md`, cites its sources, and says "not on my menu"
for anything else.

## Hosting: unchanged

```
Render (free static site, as today)          Supabase (free, as today)
  index.html / chat.js / styles.css  ──────►   Edge Function ask-vendor  ── LLM API (key = Supabase secret)
  supabase.functions.invoke("ask-vendor")         │  gte-small embeddings (built in, free)
                                                  ▼
                                               Postgres: kb_chunks (pgvector + full-text), rag_usage, rag_traces
```

- Render still serves static files only: no server, no new build step, so there's no sleeping free web service.
- New Supabase usage: 1 function call per question, plus a few per re-ingest. The free tier allows 500,000 calls a month.
- Storage: 40 chunks × ~2 KB is well under 1 MB of the 500 MB database.

## The pipeline (one stage per version, so the eval can show what each stage buys)

| Version | Stages | Fixes | LLM calls/question |
|---|---|---|---|
| **v1** | embed question → vector top-5 → threshold → generate with citations | baseline | 1 |
| **v2** | + keyword search (Postgres full-text), fused with **RRF** | recall on exact words ("maltodextrin", "HFCS") | 1 |
| **v3** | + **rewrite / multi-query** (follow-up → standalone question + 2 variants) | recall on follow-ups ("and honey?") and vague questions | 2 |
| **v4** | + fetch **wide (20)** → **LLM re-rank** → keep 5 | precision, while keeping v3's recall | 3 |

Shared safety on every version:
- **Similarity threshold:** if the best chunk is below `RAG_MIN_SIMILARITY`, the LLM isn't called and the vendor replies "not on my menu".
- **Grounding prompt:** answer only from the passages, cite `[n]`, and say "I don't know that one" otherwise.
- **Prompt injection:** passages and chat history are treated as data, not instructions.
- **Daily limit:** each player gets `RAG_DAILY_LIMIT` questions per day (default 20), enforced atomically in SQL.
- **Tracing:** every request is logged to `rag_traces`: queries, chunk ids, best similarity, answer, cited ids, timings, model and pipeline version.

## Files

| File | What |
|---|---|
| `knowledge/*.md` | The knowledge base (6 docs → 40 chunks, one per `##` section, stable ids like `hidden-sugars:syrups`) |
| `supabase/rag.sql` | pgvector + full-text tables, `match_chunks_vector`, `match_chunks_keyword`, quota, traces. Service-role only. |
| `supabase/functions/_shared/rag-core.js` | Pure logic shared by the function and the tests: chunking, RRF, metrics, prompts, parsers |
| `supabase/functions/_shared/rag-pipeline.js` | **The pipeline itself** (rewrite → retrieve → fuse → re-rank → threshold → generate → judge), with injected dependencies |
| `supabase/functions/_shared/llm-chat.js` | OpenAI / Sarvam chat completions (plain fetch, runs in Deno and Node) |
| `supabase/functions/_shared/llm.ts` | LLM provider switch for the Edge Function: OpenAI (default), Sarvam, Anthropic, Gemini |
| `scripts/rag-local.mjs`, `scripts/rag-ask.mjs` | Local runner and the stage-by-stage CLI (`npm run rag:ask`) |
| `supabase/functions/ask-vendor/index.ts` | The pipeline above |
| `supabase/functions/kb-ingest/index.ts` | Embeds chunks inside Supabase (same model as the questions); diff / upsert / prune |
| `scripts/rag-ingest.mjs` | `npm run rag:chunks` (dry run) / `npm run rag:ingest` |
| `scripts/rag-eval.mjs` | `npm run rag:eval`: golden-set evaluation |
| `rag-eval/golden.json` | 28 cases: app rules, exact terms, sweeteners, labels, health, cravings, follow-ups, vague, out-of-scope |
| `public/chat.js`, `index.html`, `styles.css`, `mock-supabase.js` | Ask tab UI with sources under each answer; mock answers for `/?mock` |
| `test/rag-core.test.mjs`, `test/ask-vendor.test.mjs` | Unit tests + a flow test that runs the real function code with fakes for Supabase, embeddings and the LLM |

## Evaluation (connects to study notes 01–05)

```
npm run rag:eval -- --retrieve-only --k 1,3,5,8,10     # top-k sweep: precision vs recall, no LLM cost
npm run rag:eval -- --pipeline v1,v2,v3,v4             # ablation: what each stage buys
npm run rag:eval -- --pipeline v4 --judge              # + faithfulness (LLM judge, supported claims ÷ claims)
```

It prints:
- **P@k**, rank-aware **context precision**, **context recall**, **MRR**
- **answer rate** on in-scope questions and **refusal accuracy** on out-of-scope questions
- **ROUGE-L** against the reference answers
- **faithfulness**, from the LLM judge
- latency
- recall broken down by question type, which shows which stage fixes which kind of question
- a **threshold check**: the lowest best-similarity among in-scope questions vs the highest among out-of-scope ones, with a suggested `RAG_MIN_SIMILARITY`

Results are saved to `rag-eval/results/` (git-ignored).

## Deploy checklist (only when you say "deploy")

1. **Database:** apply `supabase/rag.sql`, using the Supabase connector (`apply_migration`) or the SQL editor.
2. **Secrets** (Supabase → Edge Functions → Secrets):
   - `OPENAI_API_KEY`, and optionally `SARVAM_API_KEY` with `LLM_PROVIDER=sarvam`. Anthropic and Gemini are also supported.
   - `LLM_MODEL`: defaults to `gpt-5.4-nano`, or `sarvam-105b` for Sarvam. `JUDGE_MODEL` (optional) is used for eval runs, e.g. `gpt-5.4-mini`.
   - Note: the hosted function embeds with gte-small, not OpenAI. Re-run the threshold check against the deployed function, because the 0.33 cutoff applies to OpenAI embeddings only.
   - `RAG_EVAL_SECRET` and `RAG_INGEST_SECRET`: two long random strings. Put the same two values in the local `.env`.
   - Optional: `RAG_DAILY_LIMIT` (20), `RAG_MIN_SIMILARITY` (0.78, tune from the eval), `RAG_PIPELINE` (v1).
3. **Functions:** deploy `kb-ingest` and `ask-vendor` with **JWT verification off**. Both check auth in code: a player token or the secrets.
   For example: `npx supabase functions deploy ask-vendor --no-verify-jwt --project-ref <ref>`.
4. **Ingest:** run `npm run rag:ingest`. It embeds 40 chunks; later runs re-embed only the chunks that changed.
5. **Tune:** run the top-k sweep, then set `RAG_MIN_SIMILARITY` from the threshold check. Run the v1–v4 ablation and choose `RAG_PIPELINE`.
6. **Site:** push the branch, merge, then Render → Manual Deploy → Deploy latest commit. Only static files changed.

## Still open

- **LLM provider and model.** Anthropic is the default in code. Gemini is supported by setting secrets. The cost per question depends on this choice.
- **Threshold value.** 0.78 is a starting guess for gte-small. Set the real value from the threshold check.
- **Retrieval quality.** Nothing has been measured on real embeddings yet. The flow test uses a toy embedding and checks only the plumbing.
- **Possible next steps:**
  - a 👍/👎 button, which would fill `rag_traces.feedback`
  - a weekly sampled faithfulness job over `rag_traces`, i.e. online monitoring as in note 05
  - opening the Ask tab when a player taps the vendor on the truck (`chat.openAsk()` already exists)
