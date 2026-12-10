// Flow test for supabase/functions/ask-vendor/index.ts, run in Node with fakes for Deno, Supabase,
// the gte-small embedding and the Anthropic SDK. Checks the pipeline stages, not answer quality.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fakeEmbed } from "./helpers/fake-embed.mjs";
import { fakeFetch } from "./helpers/fake-llm.mjs";

const ENV = {
  SUPABASE_URL: "http://fake", SUPABASE_SERVICE_ROLE_KEY: "service", RAG_EVAL_SECRET: "eval-secret",
  RAG_DAILY_LIMIT: "2", RAG_MIN_SIMILARITY: "0.3", RAG_PIPELINE: "v1", LLM_PROVIDER: "openai",
  OPENAI_API_KEY: "fake-openai-key", JUDGE_MODEL: "gpt-5.4-mini",
  RAG_GUARD: "off", RAG_SAMPLE_RATE: "0",   // individual tests switch these on
};
let handler;

before(async () => {
  register("./helpers/edge-hooks.mjs", import.meta.url);
  globalThis.fetch = fakeFetch;
  globalThis.Deno = { env: { get: (k) => ENV[k] }, serve: (h) => { handler = h; } };
  globalThis.Supabase = { ai: { Session: class { async run(text) { return fakeEmbed(text); } } } };
  await import("../supabase/functions/ask-vendor/index.ts");
  assert.equal(typeof handler, "function");
});

const llm = () => globalThis.__llmCalls;
const db = () => globalThis.__fakeDb;
async function call(body, headers = { "x-eval-secret": "eval-secret" }) {
  llm().length = 0;
  const res = await handler(new Request("http://fake/ask-vendor", {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json() };
}

test("rejects callers who are neither signed in nor the eval script", async () => {
  const r = await call({ question: "Is honey sugar?" }, {});
  assert.equal(r.status, 401);
  const r2 = await call({ question: "Is honey sugar?" }, { "x-eval-secret": "wrong-secret" });
  assert.equal(r2.status, 401);
});

test("CORS preflight", async () => {
  const res = await handler(new Request("http://fake/ask-vendor", { method: "OPTIONS" }));
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Access-Control-Allow-Headers"), /authorization/);
});

test("v1: vector only, one LLM call, cited sources map to passages, trace logged", async () => {
  const before = db().traces.length;
  const r = await call({ question: "Is maltodextrin sugar?", pipeline: "v1" });
  assert.equal(r.status, 200);
  assert.equal(r.body.answered, true);
  assert.equal(r.body.passages.length, 5);
  assert.ok(r.body.passages.some((p) => p.id === "hidden-sugars:maltodextrin-malt-and-other-starch-sugars"));
  assert.deepEqual(r.body.sources.map((s) => s.id), r.body.passages.slice(0, 2).map((p) => p.id)); // answer cites [1] and [2]
  assert.deepEqual(llm().map((c) => c.kind), ["answer"]);
  assert.equal(llm()[0].params.model, "gpt-5.4-nano");
  assert.equal(llm()[0].params.reasoning_effort, "none");
  assert.equal(llm()[0].headers.Authorization, "Bearer fake-openai-key");
  assert.deepEqual(r.body.debug.llmCalls.map((c) => c.role), ["answer"]);
  assert.equal(db().traces.length, before + 1);
  assert.equal(db().traces.at(-1).pipeline, "v1");
});

test("v2: adds keyword search", async () => {
  db().rpcCalls.length = 0;
  const r = await call({ question: "What is HFCS?", pipeline: "v2" });
  assert.equal(r.status, 200);
  assert.ok(db().rpcCalls.includes("match_chunks_keyword"));
});

test("v3: follow-up is rewritten into standalone + variant queries before retrieval", async () => {
  const r = await call({
    question: "and honey?", pipeline: "v3",
    history: [{ role: "user", text: "Does jaggery count?" }, { role: "vendor", text: "Yes, jaggery is a free sugar [1]." }],
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.debug.queries, ["Does honey count as sugar?", "honey free sugar", "is honey allowed"]);
  assert.deepEqual(llm().map((c) => c.kind), ["rewrite", "answer"]);
  assert.match(llm()[0].params.messages[1].content, /Player: Does jaggery count\?/);
  assert.ok(r.body.debug.final.includes("sweeteners:honey-jaggery-coconut-sugar-and-syrups"));
});

test("v4: fetches wide (20) then re-ranks down to k", async () => {
  const r = await call({ question: "Is maltodextrin sugar?", pipeline: "v4" });
  assert.equal(r.status, 200);
  assert.deepEqual(llm().map((c) => c.kind), ["rewrite", "rerank", "answer"]);
  assert.equal(r.body.debug.candidates.length, 20);
  assert.equal(r.body.debug.final.length, 5);
  // the fake re-ranker reverses the order, so the final list is the tail of the candidates, reversed
  assert.deepEqual(r.body.debug.final, r.body.debug.candidates.map((c) => c.id).reverse().slice(0, 5));
});

test("below the similarity threshold, general fallback off: no LLM call, polite refusal", async () => {
  const r = await call({ question: "Who won the 2011 cricket world cup?", pipeline: "v1", general: false });
  assert.equal(r.status, 200);
  assert.equal(r.body.answered, false);
  assert.ok(r.body.debug.bestSim < 0.3);
  assert.deepEqual(llm(), []);
  assert.deepEqual(r.body.sources, []);
});

test("below the similarity threshold: off-topic is still refused after one general-fallback call", async () => {
  const r = await call({ question: "Who won the 2011 cricket world cup?", pipeline: "v1" });
  assert.equal(r.body.answered, false);
  assert.equal(r.body.general, false);
  assert.deepEqual(llm().map((c) => c.kind), ["general"]);
  assert.equal(db().traces.at(-1).refused_by, "off-topic");
});

test("below the similarity threshold: a food question gets a general answer with no sources", async () => {
  const r = await call({ question: "How do I make kheer?", pipeline: "v1" });
  assert.equal(r.body.answered, true);
  assert.equal(r.body.general, true);
  assert.match(r.body.answer, /cardamom/);
  assert.deepEqual(r.body.sources, []);
  assert.deepEqual(r.body.passages, []);
});

test("retrieve_only (top-k sweeps) and k override make no LLM calls", async () => {
  const r = await call({ question: "Is maltodextrin sugar?", pipeline: "v1", k: 3, retrieve_only: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.debug.final.length, 3);
  assert.deepEqual(llm(), []);
});

test("judge: faithfulness = supported / total claims", async () => {
  const r = await call({ question: "Is maltodextrin sugar?", pipeline: "v1", judge: true });
  assert.equal(r.body.debug.faithfulness.score, 0.5);
  assert.deepEqual(llm().map((c) => c.kind), ["answer", "judge"]);
  assert.deepEqual(llm().map((c) => c.params.model), ["gpt-5.4-nano", "gpt-5.4-mini"]); // judge uses JUDGE_MODEL
});

test("runtime: every answer carries groundedness + relevance, the trace stores them, trace_id comes back", async () => {
  const r = await call({ question: "Is maltodextrin sugar?", pipeline: "v1" });
  assert.equal(typeof r.body.trace_id, "number");
  assert.equal(r.body.checks.groundedness, 1);              // fake answer: 1 factual sentence (cited) + 1 too short to count
  assert.equal(typeof r.body.checks.relevance, "number");
  assert.equal(r.body.checks.guard.ran, false);
  const t = db().traces.find((x) => x.id === r.body.trace_id);
  assert.equal(t.checks.groundedness.cited, 1);
  assert.equal(t.draft, r.body.answer);
  assert.equal(t.sampled, false);
});

test("runtime: inline guardrail blocks an unfaithful answer BEFORE the player sees it", async () => {
  ENV.RAG_GUARD = "all";
  try {
    const r = await call({ question: "Is maltodextrin sugar?", pipeline: "v1" });
    assert.deepEqual(llm().map((c) => c.kind), ["answer", "judge"]);   // judge ran inline
    assert.equal(r.body.answered, false);                               // fake judge says 0.5 < 0.8
    assert.match(r.body.answer, /exactly what my notes say \[1\]:\n“.+”/);   // verbatim quote instead of the paraphrase
    assert.equal(r.body.sources.length, 1);
    assert.deepEqual(r.body.passages, r.body.sources);                     // [1] points at the quoted source
    assert.deepEqual({ ran: r.body.checks.guard.ran, passed: r.body.checks.guard.passed, score: r.body.checks.guard.score }, { ran: true, passed: false, score: 0.5 });
    const t = db().traces.find((x) => x.id === r.body.trace_id);
    assert.equal(t.refused_by, "guardrail");
    assert.match(t.draft, /counts as sugar/);                           // the blocked draft is kept for review
  } finally { ENV.RAG_GUARD = "off"; }
});

test("runtime: high-risk mode guards only answers built on high-risk docs", async () => {
  ENV.RAG_GUARD = "high-risk";
  try {
    const r = await call({ question: "insulin diabetes low blood sugar doctor medicine", pipeline: "v1" });
    assert.equal(r.body.checks.guard.ran, true);
    assert.match(r.body.checks.guard.reason, /health-basics/);
  } finally { ENV.RAG_GUARD = "off"; }
});

test("runtime: sampling queues live traffic for the background judge, never eval traffic", async () => {
  ENV.RAG_SAMPLE_RATE = "1";
  try {
    const evalRun = await call({ question: "Is maltodextrin sugar?" });
    assert.equal(evalRun.body.checks.sampled, false);
    db().usage.clear();
    const live = await call({ question: "Is maltodextrin sugar?" }, { Authorization: "Bearer good-user-token" });
    assert.equal(live.body.checks.sampled, true);
    assert.equal(db().traces.find((x) => x.id === live.body.trace_id).sampled, true);
  } finally { ENV.RAG_SAMPLE_RATE = "0"; db().usage.clear(); }
});

test("players: signed in, daily quota enforced, no debug or pipeline override", async () => {
  const user = { Authorization: "Bearer good-user-token" };
  const a = await call({ question: "Is maltodextrin sugar?", pipeline: "v4", k: 2 }, user);
  assert.equal(a.status, 200);
  assert.equal(a.body.pipeline, "v1");          // RAG_PIPELINE, not the requested v4
  assert.equal(a.body.debug, undefined);
  assert.equal(a.body.passages.length, 5);       // k override ignored
  const b = await call({ question: "Is honey sugar?" }, user);
  assert.equal(b.status, 200);
  const c = await call({ question: "Is jaggery sugar?" }, user);
  assert.equal(c.status, 429);                   // limit is 2 in this test
  assert.match(c.body.error, /chai break/);
});

test("bad input is rejected before any work", async () => {
  assert.equal((await call({ question: "   " })).status, 400);
  assert.equal((await call({ question: "x".repeat(600) })).status, 400);
});
