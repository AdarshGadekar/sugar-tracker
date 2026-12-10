// Live runtime dashboard data for "Ask the vendor": the same summary as the local monitor
// (scripts/monitor.html), computed over the rag_traces table. Read by public/monitor.html.
//
// Locked: every request needs the x-eval-secret header (RAG_EVAL_SECRET). Player user ids are never returned.
//   GET ?days=7&eval=0      days: 1–90 (default 7) · eval=1 includes eval-script traffic
// Deploy with JWT verification off — the secret is checked here:  supabase functions deploy rag-dashboard --no-verify-jwt

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { summarize } from "../_shared/rag-monitor-core.js";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const SECRET = Deno.env.get("RAG_EVAL_SECRET") ?? "";
const MAX_ROWS = 2000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "x-eval-secret, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "content-type": "application/json", "cache-control": "no-store" } });

function sameSecret(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const providerOf = (model: string | null) =>
  !model ? "?" : /^gpt|^o\d/.test(model) ? "openai" : /^sarvam/.test(model) ? "sarvam" : /^claude/.test(model) ? "anthropic" : /^gemini/.test(model) ? "gemini" : "?";

// rag_traces row → the trace shape the monitoring maths expects (no user_id).
// deno-lint-ignore no-explicit-any
const toTrace = (r: any) => ({
  id: String(r.id), at: r.created_at, question: r.question, answer: r.answer, draft: r.draft,
  answered: !!r.answered, refused_by: r.refused_by ?? (r.error ? "error" : null), error: r.error ?? null,
  best_sim: r.best_sim, pipeline: r.pipeline, provider: providerOf(r.model), model: r.model,
  queries: r.queries, chunk_ids: r.chunk_ids, cited_ids: r.cited_ids,
  checks: r.checks ?? {}, judged: r.judged ?? null, sampled: !!r.sampled, is_eval: !!r.is_eval,
  feedback: r.feedback ? { value: r.feedback, reason: r.feedback_reason ?? null } : null,
  timings: r.timings_ms ?? {}, tokens: r.tokens ?? null,
});

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "GET") return json({ error: "GET only" }, 405);
  if (!sameSecret(req.headers.get("x-eval-secret") ?? "", SECRET)) return json({ error: "Wrong or missing secret." }, 403);

  const url = new URL(req.url);
  const days = Math.min(90, Math.max(1, Number(url.searchParams.get("days")) || 7));
  const includeEval = url.searchParams.get("eval") === "1";
  const since = new Date(Date.now() - days * 86400_000).toISOString();

  let q = db.from("rag_traces")
    .select("id, created_at, is_eval, pipeline, model, question, queries, chunk_ids, best_sim, answered, answer, refused_by, draft, cited_ids, timings_ms, tokens, sampled, checks, judged, feedback, feedback_reason, error")
    .gte("created_at", since).order("created_at", { ascending: false }).limit(MAX_ROWS);
  if (!includeEval) q = q.eq("is_eval", false);
  const { data, error } = await q;
  if (error) return json({ error: error.message }, 500);

  const traces = (data ?? []).map(toTrace);
  return json({
    info: {
      source: "live", days, includeEval, rows: traces.length, truncated: traces.length >= MAX_ROWS,
      pipeline: Deno.env.get("RAG_PIPELINE") ?? "v1",
      provider: (Deno.env.get("LLM_PROVIDER") ?? "openai").toLowerCase(),
      model: Deno.env.get("LLM_MODEL") ?? null,
      judgeModel: Deno.env.get("JUDGE_MODEL") ?? null,
      minSimilarity: Number(Deno.env.get("RAG_MIN_SIMILARITY") ?? 0.78),
      general: (Deno.env.get("RAG_GENERAL") ?? "on").toLowerCase() !== "off",
      runtime: {
        guard: Deno.env.get("RAG_GUARD") ?? "high-risk",
        guardMin: Number(Deno.env.get("RAG_GUARD_MIN") ?? 0.8),
        sampleRate: Number(Deno.env.get("RAG_SAMPLE_RATE") ?? 0.1),
      },
    },
    summary: summarize(traces),
    traces: traces.slice(0, 200),
  });
});
