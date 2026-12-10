// Flow test for supabase/functions/rag-dashboard/index.ts: secret check, row → trace mapping, summary.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

const ENV = { SUPABASE_URL: "http://fake", SUPABASE_SERVICE_ROLE_KEY: "service", RAG_EVAL_SECRET: "eval-secret", RAG_PIPELINE: "v1" };
let handler;
const now = Date.now();
const ago = (h) => new Date(now - h * 3600_000).toISOString();

before(async () => {
  register("./helpers/edge-hooks.mjs", import.meta.url);
  globalThis.Deno = { env: { get: (k) => ENV[k] }, serve: (h) => { handler = h; } };
  await import("../supabase/functions/rag-dashboard/index.ts");
  const db = globalThis.__fakeDb;
  db.traces.push(
    { id: 1, created_at: ago(1), user_id: "u1", is_eval: false, pipeline: "v1", model: "gpt-5.4-nano", question: "Is jaggery sugar?",
      answered: true, answer: "Yes [1].", draft: "Yes [1].", best_sim: 0.9, refused_by: null, timings_ms: { total: 900 },
      tokens: { input: 100, output: 10 }, checks: { groundedness: { coverage: 1, sentences: 1, cited: 1, invalid: 0 }, relevance: 0.6 },
      feedback: 1, feedback_reason: null },
    { id: 2, created_at: ago(2), user_id: "u2", is_eval: false, pipeline: "v1", model: "gpt-5.4-nano", question: "kheer recipe",
      answered: true, answer: "Simmer rice in milk…", draft: "Simmer rice in milk…", best_sim: 0.82, refused_by: null,
      timings_ms: { total: 2000 }, checks: { general: true }, feedback: -1, feedback_reason: "too long" },
    { id: 3, created_at: ago(3), user_id: "u2", is_eval: false, pipeline: "v1", model: "gpt-5.4-nano", question: "cricket?",
      answered: false, answer: "Not on my menu", best_sim: 0.7, refused_by: "off-topic", timings_ms: { total: 700 }, checks: {} },
    { id: 4, created_at: ago(1), user_id: null, is_eval: true, pipeline: "v3", model: "gpt-5.4-nano", question: "eval q",
      answered: true, answer: "a", best_sim: 0.9, timings_ms: { total: 100 }, checks: {} },
    { id: 5, created_at: ago(24 * 30), user_id: "u1", is_eval: false, pipeline: "v1", model: "gpt-5.4-nano", question: "old",
      answered: true, answer: "a", best_sim: 0.9, timings_ms: { total: 100 }, checks: {} },
  );
});

const get = async (qs = "", headers = { "x-eval-secret": "eval-secret" }) => {
  const res = await handler(new Request(`http://fake/rag-dashboard${qs}`, { headers }));
  return { status: res.status, body: await res.json() };
};

test("rag-dashboard: refuses without the right secret", async () => {
  assert.equal((await get("", {})).status, 403);
  assert.equal((await get("", { "x-eval-secret": "nope" })).status, 403);
});

test("rag-dashboard: last 7 days of player traffic, summarised, without user ids", async () => {
  const { status, body } = await get();
  assert.equal(status, 200);
  assert.deepEqual(body.traces.map((t) => t.id), ["1", "2", "3"]);     // no eval row, nothing older than 7 days
  assert.ok(body.traces.every((t) => !("user_id" in t)));
  assert.equal(body.summary.questions, 3);
  assert.equal(body.summary.answered, 2);
  assert.deepEqual(body.summary.refusals, { "off-topic": 1 });
  assert.equal(body.summary.up, 1);
  assert.equal(body.summary.down, 1);
  assert.deepEqual(body.summary.gaps.map((g) => [g.question, g.why]), [["kheer recipe", "general answer"]]);
  assert.equal(body.traces[1].feedback.reason, "too long");
  assert.equal(body.traces[0].provider, "openai");
});

test("rag-dashboard: eval=1 and days widen the window", async () => {
  assert.equal((await get("?eval=1")).body.summary.questions, 4);
  assert.equal((await get("?days=90")).body.summary.questions, 4);
  assert.equal((await get("?days=999")).body.info.days, 90);
});
