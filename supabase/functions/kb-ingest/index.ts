// Knowledge-base ingest. Called only by scripts/rag-ingest.mjs with the x-ingest-secret header.
// Embeds inside Supabase with the same gte-small model ask-vendor uses for questions, so the
// question vectors and chunk vectors always live in the same space.
//
// Three small calls instead of one big one (Edge Functions have a short CPU budget per request):
//   { mode: "diff",   chunks: [{ id, hash }] }              → { need: [ids whose hash changed or are new] }
//   { mode: "upsert", chunks: [{ id, doc, title, heading, content, hash }] }  (a few at a time)
//   { mode: "prune",  docs: [...], keep: [ids] }            → deletes chunks of those docs not in keep
//
// Deploy:  supabase functions deploy kb-ingest --no-verify-jwt     Secret: RAG_INGEST_SECRET

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { embedText } from "../_shared/rag-core.js";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const SECRET = Deno.env.get("RAG_INGEST_SECRET") ?? "";
// deno-lint-ignore no-explicit-any
const session = new (globalThis as any).Supabase.ai.Session("gte-small");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function sameSecret(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  if (!sameSecret(req.headers.get("x-ingest-secret") ?? "", SECRET)) return json({ error: "Forbidden" }, 403);

  // deno-lint-ignore no-explicit-any
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Bad JSON" }, 400); }

  if (body.mode === "diff") {
    const ids: string[] = (body.chunks ?? []).map((c: { id: string }) => c.id);
    const { data, error } = await db.from("kb_chunks").select("id, hash").in("id", ids.length ? ids : ["-"]);
    if (error) return json({ error: error.message }, 500);
    const have = new Map((data ?? []).map((r) => [r.id, r.hash]));
    const need = (body.chunks ?? []).filter((c: { id: string; hash: string }) => have.get(c.id) !== c.hash).map((c: { id: string }) => c.id);
    return json({ need });
  }

  if (body.mode === "upsert") {
    const chunks = (body.chunks ?? []).slice(0, 10);
    const rows = [];
    for (const c of chunks) {
      const vec = await session.run(embedText(c), { mean_pool: true, normalize: true });
      rows.push({
        id: c.id, doc: c.doc, title: c.title, heading: c.heading, content: c.content, hash: c.hash,
        embedding: Array.from(vec as ArrayLike<number>), updated_at: new Date().toISOString(),
      });
    }
    const { error } = await db.from("kb_chunks").upsert(rows);
    if (error) return json({ error: error.message }, 500);
    return json({ upserted: rows.map((r) => r.id) });
  }

  if (body.mode === "prune") {
    const docs: string[] = body.docs ?? [];
    const keep = new Set<string>(body.keep ?? []);
    const { data, error } = await db.from("kb_chunks").select("id, doc");
    if (error) return json({ error: error.message }, 500);
    // Remove chunks of known docs that no longer exist, and chunks of docs that were deleted.
    const stale = (data ?? []).filter((r) => (docs.includes(r.doc) && !keep.has(r.id)) || (body.all_docs === true && !docs.includes(r.doc))).map((r) => r.id);
    if (stale.length) {
      const { error: e2 } = await db.from("kb_chunks").delete().in("id", stale);
      if (e2) return json({ error: e2.message }, 500);
    }
    return json({ deleted: stale });
  }

  return json({ error: "mode must be diff, upsert or prune" }, 400);
});
