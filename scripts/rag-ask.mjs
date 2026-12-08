// Ask the vendor from the terminal, and SEE every RAG stage happen.
//
//   npm run rag:ask -- "Is maltodextrin sugar?"
//   npm run rag:ask -- "and honey?" --history "Does jaggery count?" --pipeline v3
//   npm run rag:ask -- "kya gur sugar hai?" --pipeline v3 --provider sarvam
//   npm run rag:ask -- "Is maltodextrin sugar?" --pipeline v4 --judge --show-prompt
//
// Flags: --pipeline v1|v2|v3|v4 (default v1)  --k N  --provider openai|sarvam  --model ID  --judge-model ID
//        --min-sim X (default 0.33, tuned from the eval for text-embedding-3-small)  --judge  --show-prompt  --history "previous question"
import { cleanHistory, cleanQuestion, pipelineConfig } from "../supabase/functions/_shared/rag-core.js";
import { runPipeline } from "../supabase/functions/_shared/rag-pipeline.js";
import { loadEnv } from "./rag-env.mjs";
import { createLocalRag } from "./rag-local.mjs";

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : dflt; };
const flag = (name) => args.includes(`--${name}`);
const valued = new Set(["pipeline", "k", "provider", "model", "judge-model", "min-sim", "history"]);
const question = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--") && valued.has(args[i - 1].slice(2)))).join(" ");

const q = cleanQuestion(question);
if (!q.ok) { console.error('Usage: npm run rag:ask -- "your question" [--pipeline v3] [--provider sarvam] …'); process.exit(1); }
const history = opt("history") ? cleanHistory([{ role: "user", text: opt("history") }, { role: "vendor", text: "(earlier answer)" }]) : [];
const cfg = pipelineConfig(opt("pipeline", "v1"), { k: opt("k") ? Number(opt("k")) : undefined });
const minSimilarity = Number(opt("min-sim", process.env.RAG_LOCAL_MIN_SIMILARITY ?? 0.33));

const c = { dim: (s) => `\x1b[2m${s}\x1b[0m`, b: (s) => `\x1b[1m${s}\x1b[0m`, g: (s) => `\x1b[32m${s}\x1b[0m`, y: (s) => `\x1b[33m${s}\x1b[0m`, r: (s) => `\x1b[31m${s}\x1b[0m` };
const f3 = (x) => (typeof x === "number" ? x.toFixed(3) : "  –  ");

const rag = await createLocalRag({
  env: loadEnv(), provider: opt("provider", "openai"), model: opt("model"), judgeModel: opt("judge-model"),
  log: (m) => console.log(c.dim(m)),
});
const res = await runPipeline({ question: q.question, history, cfg, minSimilarity, deps: rag.deps, judge: flag("judge") });

const stages = [cfg.hybrid ? "vector+keyword (RRF)" : "vector", cfg.rewrite && "rewrite", cfg.rerank && `rerank ${cfg.wide}→${cfg.k}`].filter(Boolean);
console.log(`\n${c.b("Pipeline")} ${cfg.name}: ${stages.join(" · ")} · k=${cfg.k} · ${rag.info.provider}/${rag.info.model} · embeddings ${rag.info.embedModel}`);
console.log(`${c.b("Question")} ${q.question}${history.length ? c.dim(`   (history: "${history[0].text}")`) : ""}`);

if (cfg.rewrite) {
  console.log(`\n${c.b("1. Rewrite / multi-query")}`);
  res.queries.forEach((x, i) => console.log(`   ${i === 0 ? "standalone" : "variant   "}  ${x}`));
}

console.log(`\n${c.b(`${cfg.rewrite ? 2 : 1}. Retrieve`)} ${c.dim("(top hits of each search)")}`);
for (const s of res.searches) {
  const label = s.kind === "vector" ? "cosine" : "bm25  ";
  console.log(`   ${s.kind.padEnd(7)} "${s.query.slice(0, 50)}"`);
  s.hits.slice(0, 5).forEach((h, i) => console.log(`     ${i + 1}. ${label} ${f3(h.score)}  ${h.id}`));
}
if (res.searches.length > 1) {
  console.log(`   ${c.b("RRF fused")} ${c.dim("score = Σ 1/(60 + rank) over the lists")}`);
  res.candidates.slice(0, Math.min(8, res.candidates.length)).forEach((x) => console.log(`     ${String(x.rank).padStart(2)}. rrf ${f3(x.score)}  cos ${f3(x.sim)}  ${x.id}`));
}
if (res.rerankOrder) {
  console.log(`\n${c.b(`${cfg.rewrite ? 3 : 2}. Re-rank`)} ${c.dim(`LLM reordered ${res.candidates.length} candidates, keeping ${cfg.k}`)}`);
  res.rerankOrder.slice(0, cfg.k).forEach((id, i) => console.log(`     ${i + 1}. ${id}  ${c.dim(`(was #${res.candidates.findIndex((x) => x.id === id) + 1})`)}`));
}

const pass = res.bestSim >= minSimilarity;
console.log(`\n${c.b("Threshold")} best cosine ${f3(res.bestSim)} ${pass ? "≥" : "<"} ${minSimilarity} → ${pass ? c.g("answer") : c.y("refuse without calling the LLM")}`);
console.log(`${c.b("Context")} ${res.finalIds.map((id, i) => `[${i + 1}] ${id}`).join("  ")}`);

if (flag("show-prompt") && res.prompt) console.log(`\n${c.b("Prompt sent to the LLM")}\n${c.dim(res.prompt)}`);

console.log(`\n${c.b("Answer")} ${res.answered ? "" : c.y(`(not answered: ${res.refusedBy})`)}\n${res.answer}`);
if (res.cited.length) console.log(c.dim(`Sources: ${res.cited.map((x) => `${x.title} · ${x.heading}`).join(" | ")}`));
if (res.faithfulness) {
  const fz = res.faithfulness;
  console.log(`\n${c.b("Faithfulness")} ${fz.supported}/${fz.total} claims supported = ${fz.score.toFixed(2)}${fz.unsupported.length ? c.r(`\n   unsupported: ${fz.unsupported.join(" | ")}`) : ""}`);
}

console.log(`\n${c.dim(`Timings ms: ${JSON.stringify(res.timings)}`)}`);
const calls = res.llmCalls.map((x) => `${x.role}:${x.usage ? `${x.usage.input}+${x.usage.output}` : "?"} tok`).join("  ");
console.log(c.dim(`LLM calls: ${calls || "none"}   embedding tokens: ${rag.usage.embedTokens}`));
