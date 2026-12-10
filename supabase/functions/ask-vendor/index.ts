// Ask the vendor: HTTP wrapper around the shared RAG pipeline (../_shared/rag-pipeline.js).
//
//   question (+ history)
//     → [v3+] rewrite / multi-query           (LLM)
//     → embed each query                      (gte-small, built into Supabase, free)
//     → vector search  [+ keyword search v2+] (pgvector / Postgres full-text) → RRF fusion
//     → [v4] fetch wide, LLM re-rank narrow
//     → similarity threshold: too low → "I don't know"
//     → generate with numbered passages + citations (LLM)
//     → log a trace
//
// Callers: signed-in players (Authorization: Bearer <user JWT>, daily quota), or the eval script
// (x-eval-secret header; may override pipeline/k and ask for debug info + a faithfulness judge).
// Deploy with JWT verification off — auth is checked here:  supabase functions deploy ask-vendor --no-verify-jwt

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { complete, llmInfo } from "../_shared/llm.ts";
import { cleanHistory, cleanQuestion, pipelineConfig } from "../_shared/rag-core.js";
import { runPipeline } from "../_shared/rag-pipeline.js";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const EVAL_SECRET = Deno.env.get("RAG_EVAL_SECRET") ?? "";
const DAILY_LIMIT = Number(Deno.env.get("RAG_DAILY_LIMIT") ?? 20);
const MIN_SIMILARITY = Number(Deno.env.get("RAG_MIN_SIMILARITY") ?? 0.78);
const DEFAULT_PIPELINE = Deno.env.get("RAG_PIPELINE") ?? "v1";
// RAG_GENERAL=off turns off general food answers (recipes etc. not in the guide); on by default.
const GENERAL = (Deno.env.get("RAG_GENERAL") ?? "on").toLowerCase() !== "off";

const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });
// deno-lint-ignore no-explicit-any
const session = new (globalThis as any).Supabase.ai.Session("gte-small");

const deps = {
  embed: async (text: string): Promise<number[]> =>
    Array.from(await session.run(text, { mean_pool: true, normalize: true }) as ArrayLike<number>),
  vectorSearch: async (vector: number[], n: number) => {
    const { data, error } = await db.rpc("match_chunks_vector", { query_embedding: vector, match_count: n });
    if (error) throw new Error(`vector search: ${error.message}`);
    return data;
  },
  keywordSearch: async (text: string, n: number) => {
    const { data, error } = await db.rpc("match_chunks_keyword", { query_text: text, match_count: n });
    if (error) throw new Error(`keyword search: ${error.message}`);
    return data;
  },
  complete,
};

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-eval-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "content-type": "application/json" } });

function sameSecret(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const brief = (c: { id: string; title: string; heading: string }) => ({ id: c.id, title: c.title, heading: c.heading });

// Runtime checks, read per request so a secret change takes effect without a redeploy.
//   RAG_GUARD          off | high-risk | all     (inline faithfulness guardrail; default high-risk)
//   RAG_GUARD_MIN      faithfulness below this blocks the answer (default 0.8)
//   RAG_HIGH_RISK_DOCS comma-separated doc names (default health-basics)
//   RAG_SAMPLE_RATE    share of answers queued for the background judge, rag-monitor (default 0.1)
const runtimeFromEnv = () => ({
  relevance: true,
  guard: Deno.env.get("RAG_GUARD") ?? "high-risk",
  guardMin: Number(Deno.env.get("RAG_GUARD_MIN") ?? 0.8),
  highRiskDocs: (Deno.env.get("RAG_HIGH_RISK_DOCS") ?? "health-basics").split(",").map((s) => s.trim()).filter(Boolean),
  sampleRate: Number(Deno.env.get("RAG_SAMPLE_RATE") ?? 0.1),
});

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const t0 = performance.now();

  // ---------- who is asking ----------
  const isEval = sameSecret(req.headers.get("x-eval-secret") ?? "", EVAL_SECRET);
  let userId: string | null = null;
  if (!isEval) {
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data, error } = token ? await db.auth.getUser(token) : { data: null, error: true };
    if (error || !data?.user) return json({ error: "Sign in to ask the vendor." }, 401);
    userId = data.user.id;
  }

  // deno-lint-ignore no-explicit-any
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Bad request" }, 400); }
  const q = cleanQuestion(body?.question);
  if (!q.ok) return json({ error: q.error }, 400);
  const question = q.question as string;
  const history = cleanHistory(body?.history);
  const cfg = pipelineConfig(isEval && body?.pipeline ? body.pipeline : DEFAULT_PIPELINE, isEval ? { k: body?.k } : {});

  if (userId) {
    const { data: ok, error } = await db.rpc("rag_take_quota", { p_user: userId, p_limit: DAILY_LIMIT });
    if (error) return json({ error: "The vendor is busy. Try again in a bit." }, 503);
    if (!ok) return json({ error: `That's ${DAILY_LIMIT} questions today. The vendor needs a chai break. Come back tomorrow! ☕` }, 429);
  }

  const trace: Record<string, unknown> = { user_id: userId, is_eval: isEval, pipeline: cfg.name, question, model: llmInfo().model };
  try {
    const runtime = runtimeFromEnv();
    if (isEval) runtime.sampleRate = 0;              // eval traffic never goes to the live judge queue
    const r = await runPipeline({
      question, history, cfg, minSimilarity: MIN_SIMILARITY, deps, runtime,
      general: isEval && typeof body?.general === "boolean" ? body.general : GENERAL,
      judge: isEval && body?.judge === true, retrieveOnly: isEval && body?.retrieve_only === true,
    });
    const debug = isEval
      ? {
        queries: r.queries, candidates: r.candidates.map((c) => ({ id: c.id, sim: c.sim })), final: r.finalIds,
        bestSim: r.bestSim, threshold: MIN_SIMILARITY, timings: r.timings, faithfulness: r.faithfulness, llmCalls: r.llmCalls,
      }
      : undefined;
    if (r.answered === null) return json({ answered: null, answer: null, sources: [], pipeline: cfg.name, debug });

    const c = r.checks ?? {};
    const tokens = r.llmCalls.reduce((a, x) => ({ input: a.input + (x.usage?.input ?? 0), output: a.output + (x.usage?.output ?? 0) }), { input: 0, output: 0 });
    Object.assign(trace, {
      queries: r.queries, chunk_ids: r.finalIds, best_sim: r.bestSim, answered: r.answered, answer: r.answer,
      refused_by: r.refusedBy ?? null, draft: c.blockedDraft ?? (r.answered ? r.answer : null),
      cited_ids: r.cited.map((x) => x.id), timings_ms: r.timings, tokens, sampled: !!c.sampled,
      checks: {
        small_talk: c.smallTalk ?? null,
        general: r.general || null,
        groundedness: c.groundedness ? { coverage: c.groundedness.coverage, sentences: c.groundedness.sentences, cited: c.groundedness.cited, invalid: c.groundedness.invalidCitations } : null,
        relevance: c.relevance ?? null,
        guard: c.guard ?? null,
        faithfulness: c.faithfulness ? { score: c.faithfulness.score, supported: c.faithfulness.supported, total: c.faithfulness.total, unsupported: c.faithfulness.unsupported } : null,
      },
    });
    const { data: saved } = await db.from("rag_traces").insert(trace).select("id").single()
      .then((x: { data: { id: number } | null }) => x, () => ({ data: null }));

    return json({
      trace_id: saved?.id ?? null,                 // the UI sends this back with 👍 / 👎
      answered: r.answered,
      answer: r.answer,
      general: !!r.general,                        // answered from general food knowledge, not the guide
      // Citation numbers in the answer refer to these passages, so the UI can show [1] → "Hidden sugar · Syrups".
      passages: (r.answered && !r.general ? r.finalChunks : r.refusedBy === "guardrail" ? r.cited : []).map(brief),   // a blocked answer quotes r.cited[0] as [1]
      sources: r.cited.map(brief),
      pipeline: cfg.name,
      checks: {
        best_sim: r.bestSim, groundedness: c.groundedness?.coverage ?? null, relevance: c.relevance ?? null,
        guard: c.guard ?? null, faithfulness: c.faithfulness?.score ?? null, sampled: !!c.sampled, ms: r.timings.total,
      },
      ...(debug ? { debug } : {}),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error("ask-vendor failed:", msg);
    Object.assign(trace, { error: msg.slice(0, 500), answered: false, timings_ms: { total: Math.round(performance.now() - t0) } });
    await db.from("rag_traces").insert(trace).then(() => {}, () => {});
    return json({ error: "The vendor dropped the ladle 🥄 Please try again." }, 502);
  }
});
