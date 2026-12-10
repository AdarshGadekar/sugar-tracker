// Runtime checks (no reference answer needed) and the monitoring maths.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  groundedness, guardApplies, parseRelevantList, pipelineConfig, sentences, stripCitations,
  CONTEXT_RELEVANCE_SYSTEM, FAITHFULNESS_SYSTEM, ANSWER_SYSTEM, GENERAL_SYSTEM, DONT_KNOW_REPLIES,
} from "../supabase/functions/_shared/rag-core.js";
import { judgeTrace, runPipeline } from "../supabase/functions/_shared/rag-pipeline.js";
import { flagsOf, goldenCandidates, mergeTraces, needsJudge, percentile, summarize, traceFromResult } from "../scripts/rag-traces.mjs";

const close = (a, b, eps = 1e-3) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

test("sentences + stripCitations", () => {
  assert.deepEqual(sentences("Honey is sugar [1]. Jaggery too [2]!\nOk?"), ["Honey is sugar [1].", "Jaggery too [2]!", "Ok?"]);
  // seen live: the model put [1] after the full stop; it belongs to the sentence before it
  assert.deepEqual(sentences("Treat a low as your doctor says. Treating a low is never a game failure. [1]"),
    ["Treat a low as your doctor says.", "Treating a low is never a game failure. [1]"]);
  // also seen live: "[1]" at the start of the next fragment
  assert.deepEqual(sentences("Many treat it as sugar in disguise. [1] If you're strict, treat it as sugar. [1]"),
    ["Many treat it as sugar in disguise. [1]", "If you're strict, treat it as sugar. [1]"]);
  assert.equal(groundedness("Many treat it as sugar in disguise. [1] If you're strict, treat it as sugar. [1]", 5).coverage, 1);
  assert.equal(stripCitations("Honey is sugar [1, 2]."), "Honey is sugar.");
});

test("groundedness: share of factual sentences citing a real passage; short chit-chat ignored", () => {
  const g = groundedness("Yep! Honey is a free sugar [1]. Jaggery counts the same way too. It is on labels as gur [9].", 5);
  assert.equal(g.sentences, 3);            // "Yep!" ignored (fewer than 4 words)
  assert.equal(g.cited, 1);                // [9] doesn't exist, so that sentence isn't grounded
  close(g.coverage, 1 / 3);
  assert.equal(g.invalidCitations, 1);
  assert.deepEqual(g.uncited, ["Jaggery counts the same way too.", "It is on labels as gur [9]."]);
  assert.equal(groundedness("Hi there!", 3).coverage, null);
});

test("parseRelevantList", () => {
  assert.deepEqual(parseRelevantList('{"relevant": [3, 1, 3, 9]}', 5), [1, 3]);
  assert.deepEqual(parseRelevantList('{"relevant": []}', 5), []);
  assert.equal(parseRelevantList("nope", 5), null);
});

test("guardApplies: off / all / high-risk", () => {
  const chunks = [{ doc: "sweeteners" }, { doc: "health-basics" }];
  assert.equal(guardApplies("off", chunks, ["health-basics"]).applies, false);
  assert.equal(guardApplies("all", [{ doc: "x" }], []).applies, true);
  assert.equal(guardApplies("high-risk", chunks, ["health-basics"]).applies, true);
  assert.equal(guardApplies("high-risk", [{ doc: "sweeteners" }], ["health-basics"]).applies, false);
  // with citations, only what the answer actually used counts
  assert.equal(guardApplies("high-risk", chunks, ["health-basics"], [{ doc: "sweeteners" }]).applies, false);
  assert.equal(guardApplies("high-risk", chunks, ["health-basics"], [{ doc: "health-basics" }]).applies, true);
  assert.equal(guardApplies("high-risk", chunks, ["health-basics"], []).applies, true);   // no citations → whole context
});

// ---- a tiny fake world for runPipeline: 3 chunks, embeddings by keyword ----
const CHUNKS = [
  { id: "s:honey", doc: "sweeteners", title: "Sweeteners", heading: "Honey", content: "Honey is a free sugar." },
  { id: "h:insulin", doc: "health-basics", title: "Health", heading: "Insulin", content: "Treat a low as your doctor says." },
  { id: "a:hearts", doc: "app-guide", title: "App", heading: "Hearts", content: "You have 3 hearts." },
];
const vec = (t) => ["honey", "insulin", "heart"].map((w) => (String(t).toLowerCase().includes(w) ? 1 : 0.01));
function world({ answer = "Honey is a free sugar, so it counts [1].", faith = 1 } = {}) {
  const calls = [];
  return {
    calls,
    deps: {
      embed: async (t) => vec(t),
      vectorSearch: async (v, n) => CHUNKS.map((c) => {
        const cv = vec(c.content + " " + c.heading);
        const dot = v.reduce((s, x, i) => s + x * cv[i], 0) / (Math.hypot(...v) * Math.hypot(...cv));
        return { ...c, similarity: dot };
      }).sort((a, b) => b.similarity - a.similarity).slice(0, n),
      keywordSearch: async () => [],
      complete: async ({ role, system }) => {
        calls.push(role);
        if (system === ANSWER_SYSTEM) return { text: answer, model: "m", refused: false, usage: { input: 10, output: 5 } };
        if (system === FAITHFULNESS_SYSTEM) {
          return { text: JSON.stringify({ claims: [{ claim: "a", supported: true }, { claim: "b", supported: faith === 1 }] }), model: "j", refused: false };
        }
        if (system === CONTEXT_RELEVANCE_SYSTEM) return { text: '{"relevant": [1]}', model: "j", refused: false };
        return { text: "{}", model: "m", refused: false };
      },
    },
  };
}
const cfg = { ...pipelineConfig("v1"), k: 2, wide: 2 };

test("runPipeline runtime: low-risk answer → groundedness + relevance, no guard, not blocked", async () => {
  const w = world();
  const r = await runPipeline({ question: "Is honey ok?", cfg, minSimilarity: 0.2, deps: w.deps, runtime: { sampleRate: 0 } });
  assert.equal(r.answered, true);
  assert.equal(r.checks.groundedness.coverage, 1);
  assert.ok(r.checks.relevance > 0.9);
  assert.equal(r.checks.guard.ran, false);
  assert.deepEqual(w.calls, ["answer"]);
});

test("runPipeline runtime: high-risk answer is guarded inline and blocked when unfaithful", async () => {
  const w = world({ answer: "Skip sugar even when low on insulin [1].", faith: 0.5 });
  const r = await runPipeline({ question: "insulin low?", cfg, minSimilarity: 0.2, deps: w.deps, runtime: { sampleRate: 0 } });
  assert.deepEqual(w.calls, ["answer", "judge"]);
  assert.equal(r.answered, false);
  assert.equal(r.refusedBy, "guardrail");
  assert.equal(r.checks.guard.passed, false);
  assert.equal(r.checks.blockedDraft, "Skip sugar even when low on insulin [1].");
  // the player gets the high-risk source quoted word for word instead of the unfaithful paraphrase
  assert.match(r.answer, /“Treat a low as your doctor says\.”/);
  assert.deepEqual(r.cited.map((c) => c.id), ["h:insulin"]);
  assert.equal(r.checks.guard.fallback, "quoted h:insulin");
});

test("runPipeline runtime: faithful high-risk answer passes the guard", async () => {
  const w = world({ answer: "Treat a low as your doctor says [1]." });
  const r = await runPipeline({ question: "insulin low?", cfg, minSimilarity: 0.2, deps: w.deps, runtime: { sampleRate: 0 } });
  assert.equal(r.answered, true);
  assert.equal(r.checks.guard.passed, true);
  assert.equal(r.checks.faithfulness.score, 1);
});

test("runPipeline: small talk gets a friendly reply with no search and no LLM call", async () => {
  const w = world();
  let searched = false;
  const deps = { ...w.deps, embed: async (t) => { searched = true; return vec(t); } };
  for (const q of ["hi", "Hello!", "hey vendor 👋", "thanks", "Thank you so much!", "bye"]) {
    const r = await runPipeline({ question: q, cfg, minSimilarity: 0.2, deps, runtime: { sampleRate: 1 } });
    assert.equal(r.answered, true, q);
    assert.equal(r.refusedBy, null, q);
    assert.ok(r.answer.length > 0, q);
    assert.equal(r.checks.sampled, false, q);
  }
  assert.equal(searched, false);
  assert.deepEqual(w.calls, []);
});

test("runPipeline general fallback: a food question not in the guide gets a general answer, no citations", async () => {
  const w = world();
  const deps = { ...w.deps, complete: async (o) => (o.system === GENERAL_SYSTEM
    ? (w.calls.push(o.role), { text: "Soak rice, simmer in milk with cardamom, stir in chopped dates at the end.", model: "m", refused: false })
    : w.deps.complete(o)) };
  const r = await runPipeline({ question: "kheer recipe", cfg, minSimilarity: 0.99, deps, runtime: { sampleRate: 1 }, general: true });
  assert.deepEqual(w.calls, ["general"]);
  assert.equal(r.answered, true);
  assert.equal(r.general, true);
  assert.equal(r.refusedBy, null);
  assert.deepEqual(r.cited, []);
  assert.equal(r.checks.general, true);
  assert.equal(r.checks.groundedness, undefined);
  assert.equal(r.checks.sampled, false);
});

test("runPipeline general fallback: off-topic still gets the polite refusal", async () => {
  const w = world();
  const deps = { ...w.deps, complete: async (o) => (o.system === GENERAL_SYSTEM ? { text: "OFF_TOPIC", model: "m", refused: false } : w.deps.complete(o)) };
  const r = await runPipeline({ question: "cricket world cup", cfg, minSimilarity: 0.99, deps, runtime: { sampleRate: 1 }, general: true });
  assert.equal(r.answered, false);
  assert.equal(r.general, false);
  assert.equal(r.refusedBy, "off-topic");
  assert.ok(DONT_KNOW_REPLIES.includes(r.answer));
});

test("runPipeline runtime: threshold refusal makes no LLM call and is never sampled", async () => {
  const w = world();
  const r = await runPipeline({ question: "cricket world cup", cfg, minSimilarity: 0.9, deps: w.deps, runtime: { sampleRate: 1 } });
  assert.equal(r.refusedBy, "threshold");
  assert.deepEqual(w.calls, []);
  assert.equal(r.checks.sampled, false);
});

test("judgeTrace: reference-free context precision + faithfulness", async () => {
  const w = world({ faith: 0.5 });
  const j = await judgeTrace({ question: "honey?", answer: "x", chunks: CHUNKS.slice(0, 2), deps: w.deps });
  assert.deepEqual(j.relevantIds, ["s:honey"]);
  assert.equal(j.contextPrecision, 1);         // the one relevant chunk is ranked first
  assert.equal(j.contextRelevantShare, 0.5);
  assert.equal(j.faithfulness.score, 0.5);
  const j2 = await judgeTrace({ question: "honey?", answer: "x", chunks: CHUNKS.slice(0, 2), deps: w.deps, skipFaithfulness: true });
  assert.equal(j2.faithfulness, null);
});

// ---- monitoring maths ----
function fakeTrace(over = {}) {
  return {
    type: "trace", id: over.id ?? Math.random().toString(16).slice(2), at: over.at ?? "2026-12-04T10:00:00Z", question: "q",
    pipeline: "v4", provider: "openai", model: "nano", answered: true, refused_by: null, answer: "a", draft: "a", best_sim: 0.6,
    chunk_ids: ["x"], checks: { groundedness: { coverage: 1, sentences: 2, cited: 2, invalid: 0 }, relevance: 0.6, guard: { ran: false }, faithfulness: null },
    sampled: false, timings: { total: 2000 }, tokens: { input: 100, output: 20 }, ...over,
  };
}

test("mergeTraces: feedback and judge events attach to their trace; newest first", () => {
  const ts = mergeTraces([
    fakeTrace({ id: "a", at: "2026-12-04T10:00:00Z" }), fakeTrace({ id: "b", at: "2026-12-04T11:00:00Z" }),
    { type: "feedback", id: "a", value: -1, reason: "Wrong" }, { type: "feedback", id: "a", value: -1, reason: "Not helpful" },
    { type: "judge", id: "b", faithfulness: { score: 0.5 }, contextPrecision: 1 }, { type: "feedback", id: "zzz", value: 1 },
  ]);
  assert.deepEqual(ts.map((t) => t.id), ["b", "a"]);
  assert.deepEqual(ts[1].feedback.reason, "Not helpful");   // last event wins
  assert.equal(ts[0].judged.faithfulness.score, 0.5);
});

test("percentile", () => {
  assert.equal(percentile([1, 2, 3, 4, 100], 50), 3);
  assert.equal(percentile([1, 2, 3, 4, 100], 95), 100);
  assert.equal(percentile([], 50), null);
});

test("summarize: averages, alerts, flags, gaps, by-version", () => {
  const traces = [
    fakeTrace({ id: "1", judged: { faithfulness: { score: 0.5 }, contextPrecision: 0.4 } }),
    fakeTrace({ id: "2", feedback: { value: -1, reason: "Wrong" } }),
    fakeTrace({ id: "3", feedback: { value: 1 } }),
    fakeTrace({ id: "4", answered: false, refused_by: "threshold", answer: "nope", draft: null, best_sim: 0.2, checks: {} }),
    fakeTrace({ id: "5", answered: false, refused_by: "guardrail", answer: "doctor", draft: "bad", checks: { guard: { ran: true, passed: false, score: 0.4 }, faithfulness: { score: 0.4 } } }),
    fakeTrace({ id: "6", feedback: { value: -1 }, timings: { total: 12000 } }),
  ];
  const s = summarize(traces);
  assert.equal(s.questions, 6);
  close(s.answerRate, 4 / 6);
  assert.deepEqual(s.refusals, { threshold: 1, guardrail: 1 });
  close(s.faithfulness, (0.5 + 0.4) / 2);
  assert.equal(s.guardBlocks, 1);
  assert.equal(s.down, 2);
  assert.equal(s.up, 1);
  assert.ok(s.alerts.some((a) => /Faithfulness/.test(a)));
  assert.ok(s.alerts.some((a) => /👎/.test(a)));
  assert.ok(s.alerts.some((a) => /p95/.test(a)));
  assert.deepEqual(s.gaps.map((g) => g.id), ["4"]);
  assert.deepEqual(flagsOf(traces[0]), ["faithfulness 0.50", "context precision 0.40"]);
  assert.ok(flagsOf(traces[4]).includes("blocked by guardrail"));
  assert.equal(s.byVersion.length, 1);
  assert.ok(needsJudge(traces[1]));              // 👎, not judged yet
  assert.ok(!needsJudge(traces[0]));             // already judged
  assert.ok(!needsJudge(traces[3]));             // nothing to judge
});

test("goldenCandidates: flagged + gaps become draft test cases", () => {
  const out = goldenCandidates([fakeTrace({ id: "abcdef1234", feedback: { value: -1, reason: "Wrong" } }), fakeTrace({ id: "fine" })]);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, "live-abcdef12");
  assert.deepEqual(out[0].relevant, []);
  assert.ok(out[0]._why.includes("👎 (Wrong)"));
});

test("traceFromResult: tokens summed, blocked draft kept", () => {
  const t = traceFromResult({
    queries: ["q"], finalIds: ["x"], bestSim: 0.5, answered: false, refusedBy: "guardrail", answer: "safe", cited: [],
    checks: { blockedDraft: "risky", groundedness: { coverage: 1, sentences: 1, cited: 1, invalidCitations: 0, uncited: [] }, guard: { ran: true, passed: false }, sampled: true },
    timings: { total: 10 }, llmCalls: [{ role: "answer", usage: { input: 10, output: 2 } }, { role: "judge", usage: { input: 5, output: 1 } }],
  }, { id: "t1", question: "q", provider: "openai", model: "nano", pipeline: "v1" });
  assert.equal(t.draft, "risky");
  assert.deepEqual(t.tokens, { input: 15, output: 3 });
  assert.equal(t.sampled, true);
});

test("summarize: greetings are counted but kept out of quality numbers; cited rank shows how deep answers cite", () => {
  const base = { pipeline: "v1", provider: "openai", model: "m", timings: { total: 1000 } };
  const s = summarize([
    { ...base, id: "a", at: "1", question: "hi", answered: true, best_sim: -1, checks: { small_talk: "hello" }, timings: { total: 1 } },
    { ...base, id: "b", at: "2", question: "q1", answered: true, best_sim: 0.9, chunk_ids: ["x", "y", "z"], cited_ids: ["x"], checks: {} },
    { ...base, id: "c", at: "3", question: "q2", answered: true, best_sim: 0.8, chunk_ids: ["x", "y", "z"], cited_ids: ["x", "z"], checks: {} },
    { ...base, id: "d", at: "4", question: "kheer", answered: true, best_sim: 0.82, chunk_ids: ["x"], cited_ids: [], checks: { general: true } },
  ]);
  assert.equal(s.questions, 3);
  assert.equal(s.smallTalk, 1);
  assert.equal(s.general, 1);
  close(s.bestSim, (0.9 + 0.8 + 0.82) / 3);
  assert.equal(s.p50Ms, 1000);                       // the 1 ms greeting doesn't pull latency down
  assert.deepEqual(s.citedRank.counts, { 1: 1, 3: 1 });
  assert.equal(s.citedRank.max, 3);
  assert.equal(s.citedRank.k, 3);
});
