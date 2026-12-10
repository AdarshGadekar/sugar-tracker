// Local dev server: the real app + the real RAG + runtime monitoring, without deploying anything.
//
//   npm run rag:serve                      → http://localhost:5173/?mock        (the app, Ask tab = real RAG)
//                                          → http://localhost:5173/local-rag/monitor  (runtime dashboard)
//   npm run rag:serve -- --pipeline v3 --provider sarvam --sample 1 --guard all
//
// What happens on each question (the same as the Supabase function will do live):
//   1. the pipeline runs with runtime checks: retrieval gate, groundedness, answer relevance,
//      and an inline faithfulness guardrail for high-risk answers (blocks before the player sees it)
//   2. a trace is appended to rag-eval/traces.jsonl and its id is returned to the app (for 👍/👎)
//   3. if the trace was sampled, a background judge scores faithfulness + context precision AFTER the reply
//
// Login/calendar/chat still use the in-browser mock (?mock). Only the Ask tab talks to this server.
// Binds to 127.0.0.1 only.
import { createServer } from "node:http";
import { readFileSync, existsSync, statSync, writeFileSync } from "node:fs";
import { extname, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanHistory, cleanQuestion, pipelineConfig } from "../supabase/functions/_shared/rag-core.js";
import { judgeTrace, runPipeline } from "../supabase/functions/_shared/rag-pipeline.js";
import { loadEnv } from "./rag-env.mjs";
import { createLocalRag } from "./rag-local.mjs";
import { appendEvent, goldenCandidates, mergeTraces, needsJudge, newTraceId, readEvents, summarize, traceFromResult } from "./rag-traces.mjs";

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : dflt; };

const PORT = Number(opt("port", 5173));
const PIPELINE = opt("pipeline", "v4");
const runtime = {
  guard: opt("guard", "high-risk"),
  guardMin: Number(opt("guard-min", 0.8)),
  sampleRate: Number(opt("sample", 0.5)),
  relevance: true,
  highRiskDocs: ["health-basics"],
};
const minSimilarity = Number(opt("min-sim", 0.33));

const env = loadEnv();
const rag = await createLocalRag({
  env, provider: opt("provider", "openai"), model: opt("model"), judgeModel: opt("judge-model", "gpt-5.4-mini"),
  log: console.log,
});
const chunkById = new Map(rag.chunks.map((c) => [c.id, c]));

const PUBLIC = fileURLToPath(new URL("../public/", import.meta.url));
const MONITOR = fileURLToPath(new URL("../public/monitor.html", import.meta.url));
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
  ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".json": "application/json", ".ico": "image/x-icon" };

const send = (res, status, body, type = "application/json") => {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(type === "application/json" ? JSON.stringify(body) : body);
};
async function readJson(req) {
  let raw = "";
  for await (const chunk of req) { raw += chunk; if (raw.length > 20000) throw new Error("too big"); }
  return raw ? JSON.parse(raw) : {};
}

// ---------------------------------------------------------------- background judge
const judging = new Set();
async function judgeInBackground(t) {
  if (judging.has(t.id) || !t.draft) return;
  judging.add(t.id);
  try {
    const chunks = t.chunk_ids.map((id) => chunkById.get(id)).filter(Boolean);
    // If the inline guardrail already scored faithfulness, only context precision is new work.
    const j = await judgeTrace({ question: t.question, answer: t.draft, chunks, deps: rag.deps, skipFaithfulness: !!t.checks?.faithfulness });
    const faithfulness = j.faithfulness ?? t.checks?.faithfulness ?? null;
    appendEvent({ type: "judge", id: t.id, faithfulness, contextPrecision: j.contextPrecision, contextRelevantShare: j.contextRelevantShare, relevantIds: j.relevantIds, model: rag.info.judgeModel });
    console.log(`  judged ${t.id.slice(0, 8)}: faithfulness ${faithfulness?.score?.toFixed(2) ?? "–"}, context precision ${j.contextPrecision?.toFixed(2) ?? "–"}`);
  } catch (e) {
    console.error(`  judge failed for ${t.id.slice(0, 8)}: ${e.message}`);
  } finally {
    judging.delete(t.id);
  }
}

// ---------------------------------------------------------------- routes
async function api(req, res, path) {
  if (req.method === "GET" && path === "/local-rag/health") return send(res, 200, { ok: true, pipeline: PIPELINE, ...rag.info, runtime });

  if (req.method === "POST" && path === "/local-rag/ask") {
    const body = await readJson(req);
    const q = cleanQuestion(body.question);
    if (!q.ok) return send(res, 400, { error: q.error });
    const history = cleanHistory(body.history);
    const cfg = pipelineConfig(PIPELINE);
    const id = newTraceId();
    try {
      const r = await runPipeline({ question: q.question, history, cfg, minSimilarity, deps: rag.deps, runtime, general: true });
      const trace = traceFromResult(r, { id, question: q.question, history, provider: rag.info.provider, model: rag.info.model, pipeline: cfg.name });
      appendEvent(trace);
      const c = trace.checks;
      console.log(`Q ${id.slice(0, 8)} "${q.question.slice(0, 60)}" → ${r.answered ? "answered" : `refused (${r.refusedBy})`} · best ${r.bestSim.toFixed(2)}`
        + `${c.groundedness ? ` · grounded ${c.groundedness.cited}/${c.groundedness.sentences}` : ""}${typeof c.relevance === "number" ? ` · rel ${c.relevance.toFixed(2)}` : ""}`
        + `${c.guard?.ran ? ` · guard ${c.guard.passed ? "pass" : "BLOCK"} ${c.guard.score?.toFixed(2) ?? ""}` : ""} · ${r.timings.total} ms${trace.sampled ? " · sampled" : ""}`);
      send(res, 200, {
        trace_id: id, answered: r.answered, answer: r.answer, general: !!r.general, pipeline: cfg.name,
        passages: (r.answered && !r.general ? r.finalChunks : r.refusedBy === "guardrail" ? r.cited : []).map((x) => ({ id: x.id, title: x.title, heading: x.heading })),
        sources: r.cited.map((x) => ({ id: x.id, title: x.title, heading: x.heading })),
        checks: { best_sim: r.bestSim, groundedness: c.groundedness?.coverage ?? null, relevance: c.relevance, guard: c.guard, faithfulness: c.faithfulness?.score ?? null, sampled: trace.sampled, ms: r.timings.total },
      });
      if (trace.sampled) judgeInBackground({ ...trace, at: new Date().toISOString() });   // after the reply is sent
    } catch (e) {
      appendEvent({ type: "trace", id, question: q.question, pipeline: cfg.name, provider: rag.info.provider, model: rag.info.model, answered: false, refused_by: "error", answer: null, error: String(e.message ?? e), checks: {}, timings: {} });
      console.error(`Q ${id.slice(0, 8)} failed: ${e.message}`);
      send(res, 502, { error: "The vendor dropped the ladle 🥄 Please try again." });
    }
    return;
  }

  if (req.method === "POST" && path === "/local-rag/feedback") {
    const { trace_id, value, reason } = await readJson(req);
    if (![1, -1].includes(value) || typeof trace_id !== "string") return send(res, 400, { error: "trace_id and value ±1 needed" });
    const t = mergeTraces(readEvents()).find((x) => x.id === trace_id);
    if (!t) return send(res, 404, { error: "unknown trace" });
    appendEvent({ type: "feedback", id: trace_id, value, reason: typeof reason === "string" ? reason.slice(0, 80) : null });
    console.log(`  feedback ${trace_id.slice(0, 8)}: ${value === 1 ? "👍" : "👎"}${reason ? ` (${reason})` : ""}`);
    // A 👎 always earns a judge run, sampled or not.
    if (value === -1 && !t.judged) judgeInBackground(t);
    return send(res, 200, { ok: true });
  }

  if (req.method === "GET" && path === "/local-rag/traces") {
    const traces = mergeTraces(readEvents());
    return send(res, 200, { info: { pipeline: PIPELINE, ...rag.info, runtime, minSimilarity }, summary: summarize(traces), traces: traces.slice(0, 200) });
  }

  if (req.method === "POST" && path === "/local-rag/judge-pending") {
    const pending = mergeTraces(readEvents()).filter(needsJudge).slice(0, 20);
    await Promise.all(pending.map(judgeInBackground));
    return send(res, 200, { judged: pending.length });
  }

  if (req.method === "POST" && path === "/local-rag/golden-candidates") {
    const out = goldenCandidates(mergeTraces(readEvents()));
    const file = new URL("../rag-eval/golden-candidates.json", import.meta.url);
    writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
    return send(res, 200, { written: out.length, file: fileURLToPath(file) });
  }

  if (req.method === "GET" && path === "/local-rag/monitor") return send(res, 200, readFileSync(MONITOR, "utf8"), TYPES[".html"]);
  return send(res, 404, { error: "not found" });
}

function serveStatic(req, res, path) {
  const rel = normalize(decodeURIComponent(path === "/" ? "/index.html" : path)).replace(/^([/\\])+/, "");
  const file = resolve(PUBLIC, rel);
  if (!file.startsWith(PUBLIC.endsWith(sep) ? PUBLIC : PUBLIC + sep) || !existsSync(file) || !statSync(file).isFile()) {
    return send(res, 404, "Not found", "text/plain");
  }
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
  res.end(readFileSync(file));
}

createServer(async (req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  try {
    if (path.startsWith("/local-rag/")) return await api(req, res, path);
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "GET only" });
    serveStatic(req, res, path);
  } catch (e) {
    console.error(e);
    send(res, 500, { error: "server error" });
  }
}).listen(PORT, "127.0.0.1", () => {
  console.log(`\nDesserted + local RAG on http://localhost:${PORT}/?mock`);
  console.log(`Runtime monitor:        http://localhost:${PORT}/local-rag/monitor`);
  console.log(`Pipeline ${PIPELINE} · ${rag.info.provider}/${rag.info.model} · judge ${rag.info.judgeModel} · guard ${runtime.guard} (min ${runtime.guardMin}) · sample ${runtime.sampleRate * 100}% · min-sim ${minSimilarity}`);
  console.log("Traces → rag-eval/traces.jsonl\n");
});
