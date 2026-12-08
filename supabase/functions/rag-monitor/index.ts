// Background judge for live traffic. Called hourly by pg_cron (see the bottom of supabase/rag.sql),
// or by hand with the x-eval-secret header. It runs AFTER players already got their answers:
//   picks up to 20 traces that were sampled or got a 👎 and aren't judged yet,
//   scores faithfulness + reference-free context precision with the judge model, and stores them.
// Deploy:  supabase functions deploy rag-monitor --no-verify-jwt

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { complete, llmInfo } from "../_shared/llm.ts";
import { judgeTrace } from "../_shared/rag-pipeline.js";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const SECRET = Deno.env.get("RAG_EVAL_SECRET") ?? "";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function sameSecret(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (req) => {
  if (!sameSecret(req.headers.get("x-eval-secret") ?? "", SECRET)) return json({ error: "Forbidden" }, 403);

  const { data: traces, error } = await db.from("rag_traces")
    .select("id, question, draft, chunk_ids, checks, sampled, feedback")
    .is("judged_at", null).not("draft", "is", null).eq("is_eval", false)
    .or("sampled.eq.true,feedback.eq.-1")
    .order("created_at", { ascending: true }).limit(20);
  if (error) return json({ error: error.message }, 500);

  let judged = 0;
  for (const t of traces ?? []) {
    const { data: rows } = await db.from("kb_chunks").select("id, doc, title, heading, content").in("id", t.chunk_ids);
    const byId = new Map((rows ?? []).map((r) => [r.id, r]));
    const chunks = t.chunk_ids.map((id: string) => byId.get(id)).filter(Boolean);
    try {
      const j = await judgeTrace({
        question: t.question, answer: t.draft, chunks, deps: { complete },
        skipFaithfulness: !!t.checks?.faithfulness,   // the inline guardrail already scored it
      });
      const result = {
        faithfulness: j.faithfulness ?? t.checks?.faithfulness ?? null,
        contextPrecision: j.contextPrecision, contextRelevantShare: j.contextRelevantShare,
        relevantIds: j.relevantIds, model: llmInfo().judgeModel,
      };
      await db.from("rag_traces").update({ judged: result, judged_at: new Date().toISOString() }).eq("id", t.id);
      judged++;
    } catch (e) {
      console.error(`judge failed for trace ${t.id}:`, e instanceof Error ? e.message : e);
    }
  }
  return json({ judged, pending: (traces?.length ?? 0) - judged });
});
