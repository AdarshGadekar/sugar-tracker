// Local trace store + monitoring maths.
//
// Traces live in rag-eval/traces.jsonl (git-ignored) as append-only events, one JSON per line:
//   { type: "trace",    id, at, question, answer, checks, … }   written when a question is answered
//   { type: "feedback", id, at, value: 1 | -1, reason }          written when the player taps 👍 / 👎
//   { type: "judge",    id, at, faithfulness, contextPrecision }  written by the background judge
// Append-only means nothing is ever rewritten: the current state of a trace = all its events merged.
// (In Supabase the same data lives in the rag_traces table, updated in place.)
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

export const TRACE_FILE = new URL("../rag-eval/traces.jsonl", import.meta.url);

export function appendEvent(evt, file = TRACE_FILE) {
  mkdirSync(new URL("./", file), { recursive: true });
  appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...evt }) + "\n");
}

export const newTraceId = () => randomUUID();

export function readEvents(file = TRACE_FILE) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

/** Merge events into traces (newest first). */
export function mergeTraces(events) {
  const byId = new Map();
  for (const e of events) {
    if (e.type === "trace") byId.set(e.id, { ...e, feedback: null, judged: null });
    else if (byId.has(e.id) && e.type === "feedback") byId.get(e.id).feedback = { value: e.value, reason: e.reason ?? null, at: e.at };
    else if (byId.has(e.id) && e.type === "judge") byId.get(e.id).judged = e;
  }
  return [...byId.values()].sort((a, b) => (a.at < b.at ? 1 : -1));
}

/** Turn a pipeline result into a trace record. */
export function traceFromResult(res, { id, question, history = [], provider, model, pipeline }) {
  const tokens = res.llmCalls.reduce((a, c) => ({ input: a.input + (c.usage?.input ?? 0), output: a.output + (c.usage?.output ?? 0) }), { input: 0, output: 0 });
  const c = res.checks ?? {};
  return {
    type: "trace", id, question, history_len: history.length, provider, model, pipeline,
    queries: res.queries, chunk_ids: res.finalIds, best_sim: res.bestSim, answered: res.answered,
    refused_by: res.refusedBy ?? null, answer: res.answer, draft: c.blockedDraft ?? (res.answered ? res.answer : null),
    cited_ids: res.cited.map((x) => x.id),
    checks: {
      general: c.general ?? null,
      small_talk: c.smallTalk ?? null,
      groundedness: c.groundedness ? { coverage: c.groundedness.coverage, sentences: c.groundedness.sentences, cited: c.groundedness.cited, invalid: c.groundedness.invalidCitations, uncited: c.groundedness.uncited } : null,
      relevance: c.relevance ?? null,
      guard: c.guard ?? null,
      faithfulness: c.faithfulness ? { score: c.faithfulness.score, supported: c.faithfulness.supported, total: c.faithfulness.total, unsupported: c.faithfulness.unsupported } : null,
    },
    sampled: !!c.sampled,
    timings: res.timings, tokens, llm_calls: res.llmCalls.map((x) => ({ role: x.role, model: x.model, ms: x.ms, usage: x.usage })),
  };
}

// The monitoring maths is shared with the rag-dashboard Edge Function.
export { deepestCitedRank, faithOf, flagsOf, goldenCandidates, isGap, isSmallTalk, needsJudge, percentile, summarize, THRESHOLDS } from "../supabase/functions/_shared/rag-monitor-core.js";
