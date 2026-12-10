// The RAG pipeline, written once and used in two places:
//   * supabase/functions/ask-vendor  (deps = gte-small + pgvector + Postgres full-text + llm.ts)
//   * scripts/rag-local.mjs          (deps = OpenAI embeddings + in-memory cosine + BM25 + OpenAI/Sarvam)
// Every dependency is injected, so this file has no I/O of its own.
//
// deps.embed(text)                    -> number[]
// deps.vectorSearch(vector, n)        -> [{ id, doc, title, heading, content, similarity }]  best first
// deps.keywordSearch(text, n)         -> [{ id, doc, title, heading, content, rank }]        best first
// deps.complete({ role, system, prompt, effort }) -> { text, refused, model, usage? }
//   role is "rewrite" | "rerank" | "answer" | "general" | "judge", so a caller can use a different model per role.
//
// opts.general: when the guide can't answer, let the model answer food / cooking / recipe questions from
// general knowledge (GENERAL_SYSTEM, no added sugar, no citations). Off-topic questions are still refused.
//
// RUNTIME CHECKS (opts.runtime) — these need no reference answer, so they run on live traffic:
//   groundedness   every answer, free: share of factual sentences that cite a real passage
//   relevance      every answer, 1 embedding: cosine(question, answer)
//   guard          inline faithfulness judge BEFORE the player sees the answer, for high-risk answers;
//                  blocks the answer if the score is below guardMin
//   sampled        marks a share of traces for the background judge (judgeTrace below)

import {
  ANSWER_SYSTEM, buildAnswerPrompt, buildContextRelevancePrompt, buildFaithfulnessPrompt, buildRerankPrompt,
  buildRewritePrompt, cleanAnswer, CONTEXT_RELEVANCE_SYSTEM, contextPrecision, cosineSim, DONT_KNOW_REPLIES,
  FAITHFULNESS_SYSTEM, GENERAL_SYSTEM, buildGeneralPrompt, groundedness, guardFallback, guardApplies, isDontKnow,
  isOffTopic, parseCitations, parseFaithfulness, parseRelevantList, parseRerank, parseRewrite, REWRITE_SYSTEM, RERANK_SYSTEM, rrf, SMALL_TALK_REPLIES, smallTalkKind,
  stripCitations,
} from "./rag-core.js";

const now = () => performance.now();

export const DEFAULT_RUNTIME = {
  relevance: true,          // cosine(question, answer) on every answer
  guard: "high-risk",       // "off" | "high-risk" | "all"
  guardMin: 0.8,            // faithfulness below this blocks the answer
  highRiskDocs: ["health-basics"],
  sampleRate: 0.1,          // share of answered traces queued for the background judge
};

export async function runPipeline({
  question, history = [], cfg, minSimilarity, deps, judge = false, retrieveOnly = false, rand = Math.random,
  runtime = null, general: allowGeneral = false,
}) {
  const rt = runtime ? { ...DEFAULT_RUNTIME, ...runtime } : null;
  const t0 = now();
  const timings = {};
  const llmCalls = [];
  const lap = (name, since) => (timings[name] = Math.round(now() - since));
  const llm = async (role, system, prompt, effort = "low") => {
    const t = now();
    const r = await deps.complete({ role, system, prompt, effort });
    llmCalls.push({ role, model: r.model, usage: r.usage ?? null, ms: Math.round(now() - t), refused: !!r.refused });
    return r;
  };
  const dontKnow = () => DONT_KNOW_REPLIES[Math.floor(rand() * DONT_KNOW_REPLIES.length)];

  // ---------- 0. small talk ("hi", "thanks", "bye"): friendly canned reply, no search, no LLM ----------
  const talk = retrieveOnly ? null : smallTalkKind(question);
  if (talk) {
    const replies = SMALL_TALK_REPLIES[talk];
    timings.total = Math.round(now() - t0);
    return {
      cfg, queries: [question], searches: [], candidates: [], rerankOrder: null, finalIds: [], finalChunks: [],
      bestSim: -1, minSimilarity, llmCalls, timings, answered: true, answer: replies[Math.floor(rand() * replies.length)],
      cited: [], prompt: null, refusedBy: null, faithfulness: undefined, general: false,
      checks: rt || judge ? { smallTalk: talk, sampled: false } : null,
    };
  }

  // ---------- 1. rewrite / multi-query ----------
  let queries = [question];
  if (cfg.rewrite) {
    const t = now();
    const r = await llm("rewrite", REWRITE_SYSTEM, buildRewritePrompt(question, history));
    queries = r.refused ? [question] : parseRewrite(r.text, question);
    lap("rewrite", t);
  }

  // ---------- 2. retrieve: vector (+ keyword) per query, then fuse ----------
  let t = now();
  const n = cfg.rerank ? cfg.wide : cfg.k;
  const byId = new Map();
  const sim = new Map();            // best cosine similarity seen for each chunk
  const searches = [];              // what each search returned, for explaining / debugging
  await Promise.all(queries.map(async (query, qi) => {
    const vec = await deps.vectorSearch(await deps.embed(query), n);
    for (const r of vec) { byId.set(r.id, r); sim.set(r.id, Math.max(sim.get(r.id) ?? -1, r.similarity)); }
    searches.push({ order: qi * 2, kind: "vector", query, hits: vec.map((r) => ({ id: r.id, score: r.similarity })) });
    if (cfg.hybrid) {
      const kw = await deps.keywordSearch(query, n);
      for (const r of kw) byId.set(r.id, r);
      searches.push({ order: qi * 2 + 1, kind: "keyword", query, hits: kw.map((r) => ({ id: r.id, score: r.rank })) });
    }
  }));
  searches.sort((a, b) => a.order - b.order);
  const lists = searches.map((s) => s.hits.map((h) => h.id));
  const fused = lists.length === 1
    ? lists[0].map((id, i) => ({ id, score: null, rank: i + 1 }))
    : rrf(lists).map((x, i) => ({ ...x, rank: i + 1 }));
  const candidates = fused.slice(0, n).map((x) => ({ ...x, sim: sim.get(x.id) ?? null }));
  lap("retrieve", t);

  // ---------- 3. re-rank: fetch wide, keep narrow ----------
  let finalIds = candidates.slice(0, cfg.k).map((c) => c.id);
  let rerankOrder = null;
  if (cfg.rerank && candidates.length > cfg.k) {
    t = now();
    const cands = candidates.map((c) => byId.get(c.id));
    const r = await llm("rerank", RERANK_SYSTEM, buildRerankPrompt(queries[0], cands));
    if (!r.refused) {
      rerankOrder = parseRerank(r.text, cands.length).map((i) => candidates[i].id);
      finalIds = rerankOrder.slice(0, cfg.k);
    }
    lap("rerank", t);
  }
  const finalChunks = finalIds.map((id) => byId.get(id));
  const bestSim = sim.size ? Math.max(...sim.values()) : -1;

  const base = { cfg, queries, searches, candidates, rerankOrder, finalIds, finalChunks, bestSim, minSimilarity, llmCalls, timings };
  if (retrieveOnly) {
    timings.total = Math.round(now() - t0);
    return { ...base, answered: null, answer: null, cited: [], prompt: null, faithfulness: undefined, checks: null };
  }

  // ---------- 4. threshold: is the question in our docs at all? (runtime check #1, free) ----------
  let answered = false, answer, cited = [], prompt = null, refusedBy = null, draft = null;
  if (!finalChunks.length || bestSim < minSimilarity) {
    answer = dontKnow();
    refusedBy = "threshold";
  } else {
    // ---------- 5. generate, grounded, with citations ----------
    t = now();
    prompt = buildAnswerPrompt(question, finalChunks);
    const r = await llm("answer", ANSWER_SYSTEM, prompt);
    lap("generate", t);
    const text = cleanAnswer(r.text);
    if (r.refused || !text || isDontKnow(text)) {
      answer = dontKnow();
      refusedBy = r.refused ? "model-refusal" : "model-dont-know";
    } else {
      answered = true;
      answer = draft = text;
      cited = parseCitations(text, finalChunks.length).map((i) => finalChunks[i - 1]);
    }
  }

  // ---------- 5b. general food fallback: not in the guide, but still a food question ----------
  let general = false;
  if (!answered && allowGeneral) {
    t = now();
    const r = await llm("general", GENERAL_SYSTEM, buildGeneralPrompt(question, history));
    lap("general", t);
    const text = String(r.text ?? "").trim();
    if (!r.refused && !isOffTopic(text)) {
      answered = general = true;
      answer = text;
      refusedBy = null;
    } else {
      refusedBy = "off-topic";
    }
  }

  // ---------- 6. runtime checks on the answer ----------
  let checks = null;
  let faithfulness;
  if (rt || judge) {
    checks = { bestSim, threshold: minSimilarity, refusedBy, ...(general ? { general: true } : {}) };
    if (answered && !general) {      // general answers cite nothing, so the citation checks don't apply
      // groundedness (free)
      checks.groundedness = groundedness(draft, finalChunks.length);
      // answer relevance (one embedding of the answer)
      if (rt?.relevance) {
        t = now();
        const [qv, av] = await Promise.all([deps.embed(question), deps.embed(stripCitations(draft))]);
        checks.relevance = cosineSim(qv, av);
        lap("relevance", t);
      }
      // inline faithfulness guardrail (blocks before the player sees it)
      const g = rt ? guardApplies(rt.guard, finalChunks, rt.highRiskDocs, cited) : { applies: false, reason: "eval" };
      if (g.applies || judge) {
        t = now();
        const j = await llm("judge", FAITHFULNESS_SYSTEM, buildFaithfulnessPrompt(draft, finalChunks), "medium");
        faithfulness = j.refused ? null : parseFaithfulness(j.text);
        lap(g.applies ? "guard" : "judge", t);
      }
      if (g.applies) {
        const passed = faithfulness ? faithfulness.score >= rt.guardMin : false;
        checks.guard = { ran: true, reason: g.reason, min: rt.guardMin, score: faithfulness?.score ?? null, passed };
        if (!passed) {
          // Block the paraphrase; quote the most relevant high-risk source word for word instead.
          const source = [...cited, ...finalChunks].find((c) => rt.highRiskDocs.includes(c.doc)) ?? cited[0] ?? null;
          answered = false;
          refusedBy = "guardrail";
          answer = guardFallback(source);
          cited = source ? [source] : [];
          checks.guard.fallback = source ? `quoted ${source.id}` : "generic";
          checks.refusedBy = refusedBy;
          checks.blockedDraft = draft;          // kept in the trace so you can review what was blocked
        }
      } else {
        checks.guard = { ran: false, reason: g.reason };
      }
      if (faithfulness !== undefined) checks.faithfulness = faithfulness;
    }
    checks.sampled = !!rt && (draft !== null) && rand() < rt.sampleRate;
  }

  timings.total = Math.round(now() - t0);
  return { ...base, answered, answer, cited, prompt, refusedBy, faithfulness, checks, general };
}

/**
 * Background ("async") judge for a logged trace — runs after the player already has the answer.
 *   faithfulness       claims supported by the passages / all claims
 *   contextPrecision   reference-free, rank-aware: the judge decides which passages were relevant
 * Uses the answer the model drafted (even if the guardrail blocked it), so blocked drafts get scored too.
 */
export async function judgeTrace({ question, answer, chunks, deps, skipFaithfulness = false }) {
  const llmCalls = [];
  const call = async (system, prompt) => {
    const t = now();
    const r = await deps.complete({ role: "judge", system, prompt, effort: "medium" });
    llmCalls.push({ role: "judge", model: r.model, usage: r.usage ?? null, ms: Math.round(now() - t) });
    return r;
  };
  const [ctx, faith] = await Promise.all([
    call(CONTEXT_RELEVANCE_SYSTEM, buildContextRelevancePrompt(question, chunks)),
    skipFaithfulness || !answer ? null : call(FAITHFULNESS_SYSTEM, buildFaithfulnessPrompt(answer, chunks)),
  ]);
  const relevantNums = ctx.refused ? null : parseRelevantList(ctx.text, chunks.length);
  const ids = chunks.map((c) => c.id);
  const relevantIds = relevantNums ? relevantNums.map((i) => ids[i - 1]) : null;
  return {
    contextPrecision: relevantIds ? contextPrecision(ids, relevantIds) : null,
    contextRelevantShare: relevantIds ? relevantIds.length / Math.max(1, ids.length) : null,
    relevantIds,
    faithfulness: faith && !faith.refused ? parseFaithfulness(faith.text) : null,
    llmCalls,
  };
}
