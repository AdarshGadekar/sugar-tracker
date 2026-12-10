// Offline evaluation of "Ask the vendor" against the golden set (rag-eval/golden.json).
//
//   npm run rag:eval                                   # current default pipeline (v1), k=5
//   npm run rag:eval -- --pipeline v1,v2,v3,v4         # compare the stages (ablation)
//   npm run rag:eval -- --retrieve-only --k 1,3,5,8,10 # top-k sweep: precision vs recall, no LLM cost
//   npm run rag:eval -- --pipeline v4 --judge          # + LLM faithfulness judge
//   npm run rag:eval -- --only maltodextrin,juice      # a few cases
//
//   --local                 run the pipeline on this machine (OpenAI embeddings + in-memory search) instead of
//                           calling the deployed function. Add --provider sarvam, --model ID, --judge-model ID.
//
// Deployed mode needs SUPABASE_URL and RAG_EVAL_SECRET in .env (same value as the Edge Function secret).
// Local mode needs OPENAI_API_KEY (and SARVAM_API_KEY for --provider sarvam).
// Results are also saved to rag-eval/results/<timestamp>.json.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  cleanHistory, contextPrecision, contextRecall, mean, pipelineConfig, precisionAtK, reciprocalRank, rougeL,
} from "../supabase/functions/_shared/rag-core.js";
import { runPipeline } from "../supabase/functions/_shared/rag-pipeline.js";
import { functionUrl, loadEnv, need } from "./rag-env.mjs";
import { createLocalRag } from "./rag-local.mjs";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : dflt;
};
const flag = (name) => process.argv.includes(`--${name}`);

const pipelines = arg("pipeline", "v1").split(",");
const ks = arg("k", "5").split(",").map(Number);
const retrieveOnly = flag("retrieve-only");
const judge = flag("judge");
const only = arg("only", "") ? new Set(arg("only").split(",")) : null;

const local = flag("local");
const env = loadEnv();
if (!local) need(env, "SUPABASE_URL", "RAG_EVAL_SECRET");
let golden = JSON.parse(readFileSync(new URL("../rag-eval/golden.json", import.meta.url), "utf8"));
if (only) golden = golden.filter((g) => only.has(g.id));

const localRag = local
  ? await createLocalRag({ env, provider: arg("provider", "openai"), model: arg("model"), judgeModel: arg("judge-model"), log: console.log })
  : null;
const localMinSim = Number(arg("min-sim", env.RAG_LOCAL_MIN_SIMILARITY ?? 0.33));
if (local) console.log(`Local mode: ${localRag.info.provider}/${localRag.info.model}, judge ${localRag.info.judgeModel}, embeddings ${localRag.info.embedModel}, min-sim ${localMinSim}`);

async function ask(g, pipeline, k) {
  if (local) return askLocal(g, pipeline, k);
  return askDeployed(g, pipeline, k);
}

async function askLocal(g, pipeline, k) {
  const started = Date.now();
  const r = await runPipeline({
    question: g.question, history: cleanHistory(g.history ?? []), cfg: pipelineConfig(pipeline, { k }),
    minSimilarity: localMinSim, deps: localRag.deps, judge, retrieveOnly, general: true,
  });
  return {
    answered: r.answered, answer: r.answer, general: r.general, ms: Date.now() - started,
    debug: { queries: r.queries, final: r.finalIds, bestSim: r.bestSim, faithfulness: r.faithfulness, llmCalls: r.llmCalls },
  };
}

async function askDeployed(g, pipeline, k) {
  const url = functionUrl(env, "ask-vendor");
  const started = Date.now();
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-eval-secret": env.RAG_EVAL_SECRET,
      ...(env.SUPABASE_ANON_KEY ? { apikey: env.SUPABASE_ANON_KEY } : {}),
    },
    body: JSON.stringify({ question: g.question, history: g.history ?? [], pipeline, k, retrieve_only: retrieveOnly, judge, debug: true }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${g.id}: HTTP ${res.status} ${data.error ?? ""}`);
  return { ...data, ms: Date.now() - started };
}

const fmt = (x, d = 2) => (x == null ? "  –  " : x.toFixed(d));
const runs = [];

for (const pipeline of pipelines) {
  for (const k of ks) {
    const label = `${pipeline} k=${k}${retrieveOnly ? " (retrieval only)" : ""}`;
    process.stdout.write(`\n▶ ${label}\n`);
    const rows = [];
    for (const g of golden) {
      try {
        const r = await ask(g, pipeline, k);
        const final = r.debug?.final ?? [];
        const inScope = g.relevant.length > 0;
        const row = {
          id: g.id, type: g.type, inScope, final, queries: r.debug?.queries, bestSim: r.debug?.bestSim,
          precision: inScope ? precisionAtK(final, g.relevant) : null,
          ctxPrecision: inScope ? contextPrecision(final, g.relevant) : null,
          recall: inScope ? contextRecall(final, g.relevant) : null,
          rr: inScope ? reciprocalRank(final, g.relevant) : null,
          answered: r.answered,
          general: r.general ?? null,
          answer: r.answer,
          rougeL: !retrieveOnly && inScope && r.answered ? rougeL(r.answer, g.reference).f1 : null,
          faithfulness: r.debug?.faithfulness?.score ?? null,
          unsupported: r.debug?.faithfulness?.unsupported ?? [],
          ms: r.ms,
        };
        rows.push(row);
        // out-of-scope: should be refused; "general" (food, not in the guide): should get a general answer
        const outcomeOk = g.type === "general" ? r.answered === true && r.general === true : r.answered === false;
        const mark = inScope ? (row.recall === 1 ? "✓" : row.recall > 0 ? "~" : "✗") : retrieveOnly ? "·" : outcomeOk ? "✓" : "✗";
        process.stdout.write(`  ${mark} ${g.id.padEnd(18)} R=${fmt(row.recall)} P=${fmt(row.precision)} sim=${fmt(row.bestSim, 3)}`
          + `${retrieveOnly ? "" : ` answered=${r.answered}`}${row.faithfulness != null ? ` faith=${fmt(row.faithfulness)}` : ""}\n`);
      } catch (e) {
        rows.push({ id: g.id, type: g.type, error: String(e.message ?? e) });
        process.stdout.write(`  ! ${g.id}: ${e.message ?? e}\n`);
      }
    }
    runs.push({ label, pipeline, k, rows });
  }
}

// ---------- summary ----------
const summarise = (rows) => {
  const ins = rows.filter((r) => r.inScope && !r.error);
  const oos = rows.filter((r) => r.inScope === false && r.type !== "general" && !r.error);
  const gen = rows.filter((r) => r.type === "general" && !r.error);
  return {
    precision: mean(ins.map((r) => r.precision)),
    ctxPrecision: mean(ins.map((r) => r.ctxPrecision)),
    recall: mean(ins.map((r) => r.recall)),
    mrr: mean(ins.map((r) => r.rr)),
    answerRate: retrieveOnly ? null : mean(ins.map((r) => (r.answered ? 1 : 0))),
    refusalAcc: retrieveOnly ? null : mean(oos.map((r) => (r.answered === false ? 1 : 0))),
    generalRate: retrieveOnly ? null : mean(gen.map((r) => (r.answered && r.general ? 1 : 0))),
    rougeL: mean(ins.map((r) => r.rougeL)),
    faithfulness: mean(ins.map((r) => r.faithfulness)),
    ms: mean(rows.filter((r) => !r.error).map((r) => r.ms)),
    errors: rows.filter((r) => r.error).length,
  };
};

console.log("\n=== Summary (in-scope questions for retrieval/answer metrics; out-of-scope for refusals; general food questions for General) ===");
console.log("config                         P@k   CtxP  Recall  MRR   Answered  Refused-OOS  General  ROUGE-L  Faith   ms     err");
for (const run of runs) {
  const s = (run.summary = summarise(run.rows));
  console.log(`${run.label.padEnd(30)} ${fmt(s.precision)}  ${fmt(s.ctxPrecision)}  ${fmt(s.recall)}   ${fmt(s.mrr)}  ${fmt(s.answerRate).padStart(6)}    ${fmt(s.refusalAcc).padStart(6)}       ${fmt(s.generalRate).padStart(5)}    ${fmt(s.rougeL)}    ${fmt(s.faithfulness)}  ${String(Math.round(s.ms ?? 0)).padStart(5)}  ${s.errors}`);
}

// Recall by question type for the last run: shows WHICH stage fixes WHICH kind of question.
const last = runs.at(-1);
const types = [...new Set(last.rows.filter((r) => r.inScope).map((r) => r.type))];
console.log("\nRecall by question type (each run):");
console.log("config".padEnd(30) + types.map((t) => t.padStart(12)).join(""));
for (const run of runs) {
  console.log(run.label.padEnd(30) + types.map((t) => fmt(mean(run.rows.filter((r) => r.type === t && !r.error).map((r) => r.recall))).padStart(12)).join(""));
}

// Threshold check: the best similarity of in-scope vs out-of-scope questions.
const sims = (pred) => last.rows.filter((r) => !r.error && pred(r) && typeof r.bestSim === "number").map((r) => r.bestSim);
const inSims = sims((r) => r.inScope), oosSims = sims((r) => !r.inScope && r.type !== "general");
if (inSims.length && oosSims.length) {
  const lo = Math.min(...inSims), hi = Math.max(...oosSims);
  console.log(`\nThreshold check (${last.label}): lowest in-scope best-sim ${lo.toFixed(3)}, highest out-of-scope ${hi.toFixed(3)}.`);
  console.log(lo > hi
    ? `  Separable. A threshold between them, e.g. RAG_MIN_SIMILARITY=${((lo + hi) / 2).toFixed(3)}, answers all in-scope and refuses all out-of-scope.`
    : "  Overlap: no single threshold separates them. Pick one that trades a few refusals against a few off-topic answers, and rely on the prompt's \"I don't know\" rule for the rest.");
}

if (localRag) {
  const u = localRag.usage;
  console.log(`\nToken usage this run: embeddings ${u.embedTokens}; ` + Object.entries(u.byModel)
    .map(([m, x]) => `${m}: ${x.calls} calls, ${x.input} in + ${x.output} out`).join("; "));
}

mkdirSync(new URL("../rag-eval/results/", import.meta.url), { recursive: true });
const out = new URL(`../rag-eval/results/${new Date().toISOString().replace(/[:.]/g, "-")}.json`, import.meta.url);
writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), retrieveOnly, judge, runs }, null, 2));
console.log(`\nSaved ${out.pathname}`);
