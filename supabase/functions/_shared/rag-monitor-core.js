// Monitoring maths for "Ask the vendor": pure functions over trace records, no I/O.
// Used by the local dev server (scripts/rag-serve.mjs, traces from rag-eval/traces.jsonl) and by the
// rag-dashboard Edge Function (traces from the rag_traces table), so both dashboards show the same numbers.
//
// A trace: { id, at, question, answer, draft, answered, refused_by, best_sim, pipeline, provider, model,
//            checks: { groundedness, relevance, guard, faithfulness, general }, judged, sampled,
//            feedback: { value, reason } | null, timings: { total }, tokens: { input, output } }

export const THRESHOLDS = {
  faithfulness: 0.85,   // alert if the average judged faithfulness drops below this
  groundedness: 0.8,    // alert if the average citation coverage drops below this
  relevance: 0.3,       // flag single answers below this cosine (text-embedding-3-small scale)
  refusalRate: 0.3,     // alert if more than 30% of questions are refused
  downRate: 0.2,        // alert if more than 20% of rated answers get 👎
  p95Ms: 8000,          // alert if the slowest 5% take longer than 8 s
};

const avg = (xs) => { const v = xs.filter((x) => typeof x === "number" && !Number.isNaN(x)); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
export function percentile(xs, p) {
  const v = xs.filter((x) => typeof x === "number").sort((a, b) => a - b);
  if (!v.length) return null;
  return v[Math.min(v.length - 1, Math.ceil((p / 100) * v.length) - 1)];
}

/** Best available faithfulness for a trace: the background judge if it ran, else the inline guardrail. */
export const faithOf = (t) => t.judged?.faithfulness?.score ?? t.checks?.faithfulness?.score ?? null;

export function flagsOf(t, th = THRESHOLDS) {
  const f = [];
  const faith = faithOf(t);
  if (t.refused_by === "guardrail") f.push("blocked by guardrail");
  if (faith !== null && faith < 0.8) f.push(`faithfulness ${faith.toFixed(2)}`);
  const g = t.checks?.groundedness;
  if (g && g.coverage !== null && g.coverage < 0.5) f.push(`only ${g.cited}/${g.sentences} sentences cited`);
  if (g?.invalid) f.push(`${g.invalid} invalid citation(s)`);
  if (typeof t.checks?.relevance === "number" && t.checks.relevance < th.relevance) f.push(`low relevance ${t.checks.relevance.toFixed(2)}`);
  if (t.judged?.contextPrecision !== null && t.judged?.contextPrecision !== undefined && t.judged.contextPrecision < 0.5) f.push(`context precision ${t.judged.contextPrecision.toFixed(2)}`);
  if (t.feedback?.value === -1) f.push(`👎${t.feedback.reason ? ` (${t.feedback.reason})` : ""}`);
  return f;
}

/** A question the guide couldn't answer: refused for lack of content, or answered from general knowledge. */
export const isGap = (t) => ["threshold", "model-dont-know"].includes(t.refused_by) || !!t.checks?.general;

/** Greetings / thanks / bye: answered from a canned list with no search, so they're kept out of quality numbers. */
export const isSmallTalk = (t) => !!(t.checks?.small_talk || t.checks?.smallTalk);

/**
 * Where in the top-k list the answer's citations point (1 = the best-ranked passage). If answers keep citing
 * the last passages, k is too small; if they only ever cite #1–#2, k could shrink. null if nothing was cited.
 */
export function deepestCitedRank(t) {
  const ids = t.chunk_ids ?? [];
  const ranks = (t.cited_ids ?? []).map((id) => ids.indexOf(id) + 1).filter((r) => r > 0);
  return ranks.length ? Math.max(...ranks) : null;
}

/** Needs the background judge: sampled or 👎, has a draft answer, not judged yet. */
export const needsJudge = (t) => !t.judged && !!t.draft && (t.sampled || t.feedback?.value === -1);

export function summarize(allTraces, th = THRESHOLDS) {
  // Quality numbers are over real questions; small talk is only counted.
  const smallTalk = allTraces.filter(isSmallTalk).length;
  const traces = allTraces.filter((t) => !isSmallTalk(t));
  const n = traces.length;
  const answered = traces.filter((t) => t.answered);
  const refusals = {};
  for (const t of traces) if (!t.answered && t.refused_by) refusals[t.refused_by] = (refusals[t.refused_by] ?? 0) + 1;
  const citedRanks = answered.filter((t) => !t.checks?.general).map(deepestCitedRank).filter((r) => r !== null);
  const rankCounts = {};
  for (const r of citedRanks) rankCounts[r] = (rankCounts[r] ?? 0) + 1;
  const rated = traces.filter((t) => t.feedback);
  const down = rated.filter((t) => t.feedback.value === -1).length;
  const faithVals = traces.map(faithOf).filter((x) => x !== null);
  const s = {
    questions: n,
    smallTalk,
    answered: answered.length,
    general: answered.filter((t) => t.checks?.general).length,
    answerRate: n ? answered.length / n : null,
    refusals,
    refusalRate: n ? (n - answered.length) / n : null,
    bestSim: avg(traces.map((t) => t.best_sim).filter((x) => typeof x === "number" && x >= 0)),   // -1 = no search ran
    citedRank: { p50: percentile(citedRanks, 50), p95: percentile(citedRanks, 95), max: citedRanks.length ? Math.max(...citedRanks) : null,
      n: citedRanks.length, k: Math.max(0, ...traces.map((t) => t.chunk_ids?.length ?? 0)), counts: rankCounts },
    groundedness: avg(answered.map((t) => t.checks?.groundedness?.coverage)),
    relevance: avg(answered.map((t) => t.checks?.relevance)),
    faithfulness: avg(faithVals),
    faithfulnessN: faithVals.length,
    contextPrecision: avg(traces.map((t) => t.judged?.contextPrecision)),
    judged: traces.filter((t) => t.judged).length,
    guardRuns: traces.filter((t) => t.checks?.guard?.ran).length,
    guardBlocks: traces.filter((t) => t.refused_by === "guardrail").length,
    pendingJudge: traces.filter(needsJudge).length,
    up: rated.length - down,
    down,
    downRate: rated.length ? down / rated.length : null,
    p50Ms: percentile(traces.map((t) => t.timings?.total), 50),
    p95Ms: percentile(traces.map((t) => t.timings?.total), 95),
    tokens: traces.reduce((a, t) => ({ input: a.input + (t.tokens?.input ?? 0), output: a.output + (t.tokens?.output ?? 0) }), { input: 0, output: 0 }),
  };
  const alerts = [];
  if (s.faithfulness !== null && s.faithfulness < th.faithfulness) alerts.push(`Faithfulness ${s.faithfulness.toFixed(2)} is below ${th.faithfulness}`);
  if (s.groundedness !== null && s.groundedness < th.groundedness) alerts.push(`Groundedness ${s.groundedness.toFixed(2)} is below ${th.groundedness}`);
  if (s.refusalRate !== null && n >= 5 && s.refusalRate > th.refusalRate) alerts.push(`${Math.round(s.refusalRate * 100)}% of questions were refused (limit ${th.refusalRate * 100}%)`);
  if (s.downRate !== null && rated.length >= 3 && s.downRate > th.downRate) alerts.push(`${Math.round(s.downRate * 100)}% of rated answers got 👎 (limit ${th.downRate * 100}%)`);
  if (s.p95Ms !== null && s.p95Ms > th.p95Ms) alerts.push(`p95 latency ${(s.p95Ms / 1000).toFixed(1)} s is above ${th.p95Ms / 1000} s`);
  s.alerts = alerts;

  // Breakdown by pipeline + model: did a change of version move live quality?
  const groups = {};
  for (const t of traces) (groups[`${t.pipeline} · ${t.provider}/${t.model}`] ??= []).push(t);
  s.byVersion = Object.entries(groups).map(([k, ts]) => ({
    version: k, questions: ts.length,
    answerRate: ts.filter((t) => t.answered).length / ts.length,
    groundedness: avg(ts.filter((t) => t.answered).map((t) => t.checks?.groundedness?.coverage)),
    relevance: avg(ts.filter((t) => t.answered).map((t) => t.checks?.relevance)),
    faithfulness: avg(ts.map(faithOf).filter((x) => x !== null)),
    p95Ms: percentile(ts.map((t) => t.timings?.total), 95),
  }));

  s.flagged = traces.map((t) => ({ id: t.id, at: t.at, question: t.question, flags: flagsOf(t, th) })).filter((x) => x.flags.length);
  // Knowledge gaps: questions we couldn't answer from the docs — candidates for new knowledge.
  // General answers count too: the guide had nothing, so the model answered from general food knowledge.
  s.gaps = traces.filter(isGap).map((t) => ({ id: t.id, question: t.question, best_sim: t.best_sim, why: t.checks?.general ? "general answer" : t.refused_by }));
  return s;
}

/** Flagged traces turned into draft golden-set cases (you fill in `relevant` + `reference`). */
export function goldenCandidates(traces, th = THRESHOLDS) {
  return traces.filter((t) => flagsOf(t, th).length || isGap(t)).map((t) => ({
    id: `live-${t.id.slice(0, 8)}`,
    type: "from-production",
    question: t.question,
    relevant: [],
    reference: "",
    _why: [...flagsOf(t, th), ...(t.refused_by && t.refused_by !== "guardrail" ? [`refused: ${t.refused_by}`] : [])],
    _retrieved: t.chunk_ids,
    _answer: t.draft ?? t.answer,
  }));
}
