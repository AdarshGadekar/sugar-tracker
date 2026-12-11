import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import {
  smallTalkKind, isOffTopic,
  chunkMarkdown, slug, embedText, hashText, rrf, contextPrecision, precisionAtK, contextRecall,
  reciprocalRank, hitAtK, rougeL, mean, cleanQuestion, cleanHistory, buildAnswerPrompt, parseCitations,
  isDontKnow, parseRewrite, parseRerank, pipelineConfig, PIPELINES, parseFaithfulness, bm25Index, terms, cosineSim, cleanAnswer,
} from "../supabase/functions/_shared/rag-core.js";

const close = (a, b, eps = 1e-3) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

test("chunkMarkdown: one chunk per ## section, title from #, stable ids", () => {
  const md = "# Guide\n\nIntro line.\n\n## First Part\n\nA.\n\nB.\n\n## Q & A\n\nC.";
  const cs = chunkMarkdown(md, { doc: "g" });
  assert.deepEqual(cs.map((c) => c.id), ["g:introduction", "g:first-part", "g:q-and-a"]);
  assert.equal(cs[1].title, "Guide");
  assert.equal(cs[1].heading, "First Part");
  assert.equal(cs[1].content, "A.\nB.");
});

test("chunkMarkdown: long sections split into numbered parts under maxChars", () => {
  const para = "Sugar is sweet. ".repeat(20).trim();   // ~320 chars
  const md = `# T\n## Big\n${para}\n\n${para}\n\n${para}`;
  const cs = chunkMarkdown(md, { doc: "d", maxChars: 400 });
  assert.deepEqual(cs.map((c) => c.id), ["d:big", "d:big-2", "d:big-3"]);
  assert.ok(cs.every((c) => c.content.length <= 400));
});

test("chunkMarkdown: duplicate headings are rejected (ids must be unique)", () => {
  assert.throws(() => chunkMarkdown("# T\n## Same\na\n## Same\nb", { doc: "d" }), /Duplicate chunk id/);
});

test("knowledge base: every doc chunks cleanly, ids unique across docs", () => {
  const dir = new URL("../knowledge/", import.meta.url);
  const ids = new Set();
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".md"))) {
    for (const c of chunkMarkdown(readFileSync(new URL(f, dir), "utf8"), { doc: f.replace(/\.md$/, "") })) {
      assert.ok(!ids.has(c.id), c.id);
      ids.add(c.id);
      assert.ok(c.content.length > 50 && c.content.length <= 900, c.id);
    }
  }
  assert.ok(ids.size >= 30);
});

test("golden set only names chunk ids that exist", () => {
  const dir = new URL("../knowledge/", import.meta.url);
  const ids = new Set();
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".md"))) {
    chunkMarkdown(readFileSync(new URL(f, dir), "utf8"), { doc: f.replace(/\.md$/, "") }).forEach((c) => ids.add(c.id));
  }
  const golden = JSON.parse(readFileSync(new URL("../rag-eval/golden.json", import.meta.url), "utf8"));
  assert.ok(golden.length >= 15);
  for (const g of golden) {
    for (const id of g.relevant) assert.ok(ids.has(id), `${g.id}: unknown chunk ${id}`);
    if (g.relevant.length) assert.ok(g.reference, `${g.id}: needs a reference answer`);
  }
});

test("slug / embedText / hashText", () => {
  assert.equal(slug("Don't let yourself get too hungry"), "don-t-let-yourself-get-too-hungry");
  assert.equal(embedText({ title: "T", heading: "H", content: "C" }), "T — H\nC");
  assert.equal(hashText("abc"), hashText("abc"));
  assert.notEqual(hashText("abc"), hashText("abd"));
  assert.match(hashText(""), /^[0-9a-f]{8}$/);
});

test("rrf: items found by both lists rise to the top", () => {
  const fused = rrf([["a", "b", "c"], ["c", "d", "a"]]);
  assert.deepEqual(fused.map((x) => x.id).slice(0, 2), ["a", "c"]);
  close(fused[0].score, 1 / 61 + 1 / 63);
  assert.equal(fused.length, 4);
});

test("context precision is rank-aware; plain precision isn't", () => {
  const rel = ["A", "B"];
  close(contextPrecision(["A", "B", "x", "y", "z"], rel), 1.0);       // relevant first
  close(contextPrecision(["x", "y", "z", "A", "B"], rel), (1 / 4 + 2 / 5) / 2);
  close(precisionAtK(["A", "B", "x", "y", "z"], rel), 0.4);
  close(precisionAtK(["x", "y", "z", "A", "B"], rel), 0.4);
  assert.equal(contextPrecision(["x"], rel), 0);
});

test("study-note example: needed A,B,C; retrieved A,B,D,E,F -> P 0.40, R 0.67", () => {
  const retrieved = ["A", "B", "D", "E", "F"], needed = ["A", "B", "C"];
  close(precisionAtK(retrieved, needed), 0.4);
  close(contextRecall(retrieved, needed), 2 / 3);
  assert.equal(contextRecall(retrieved, []), null);
});

test("reciprocal rank and hit@k", () => {
  assert.equal(reciprocalRank(["x", "A"], ["A"]), 0.5);
  assert.equal(hitAtK(["x", "A"], ["A"]), 1);
  assert.equal(hitAtK(["x"], ["A"]), 0);
});

test("rougeL matches note 03 example B (reordered sentence)", () => {
  // ref: "the cat sat on the mat", cand: "on the mat the cat sat" -> LCS 3 ("the cat sat" or "on the mat")... F1 = 0.5
  const r = rougeL("on the mat the cat sat", "the cat sat on the mat");
  close(r.f1, 0.5);
  assert.equal(rougeL("", "x").f1, 0);
});

test("mean ignores nulls", () => {
  assert.equal(mean([1, null, 0]), 0.5);
  assert.equal(mean([null]), null);
});

test("cleanQuestion / cleanHistory", () => {
  assert.equal(cleanQuestion("  is   honey ok? ").question, "is honey ok?");
  assert.equal(cleanQuestion("   ").ok, false);
  assert.equal(cleanQuestion("x".repeat(501)).ok, false);
  const h = cleanHistory([{ role: "user", text: "a" }, { role: "system", text: "evil" }, { role: "vendor", text: " b " }, null]);
  assert.deepEqual(h, [{ role: "user", text: "a" }, { role: "vendor", text: "b" }]);
  assert.equal(cleanHistory(Array(10).fill({ role: "user", text: "q" })).length, 6);
});

test("answer prompt numbers passages; citations parsed and bounded", () => {
  const p = buildAnswerPrompt("Is honey sugar?", [{ title: "T", heading: "H", content: "Honey is a free sugar." }]);
  assert.match(p, /\[1\] \(T — H\)\nHoney is a free sugar\./);
  assert.deepEqual(parseCitations("Yes [2]. Also [1, 2] and [9].", 3), [2, 1]);
  assert.ok(isDontKnow("I don't know that one."));
  assert.ok(!isDontKnow("Honey counts [1]."));
});

test("cleanAnswer: drops a refusal line tacked onto a real answer (seen with sarvam-105b)", () => {
  assert.equal(cleanAnswer("Haan, gur sugar hai [1].\nI don't know that one."), "Haan, gur sugar hai [1].");
  assert.equal(cleanAnswer("I don't know that one."), "I don't know that one.");
  assert.equal(cleanAnswer("  Honey counts [1]. "), "Honey counts [1].");
});

test("parseRewrite: JSON with noise around it; falls back to the question", () => {
  const t = 'Sure! {"standalone": "Is honey allowed?", "variants": ["honey free sugar", "Is honey allowed?", ""]}';
  assert.deepEqual(parseRewrite(t, "what about honey?"), ["Is honey allowed?", "honey free sugar"]);
  assert.deepEqual(parseRewrite("not json", "what about honey?"), ["what about honey?"]);
});

test("parseRerank: 1-based -> 0-based, drops invalid, falls back to identity", () => {
  assert.deepEqual(parseRerank('{"ranking": [3, 1, 3, 99, "2"]}', 3), [2, 0, 1]);
  assert.deepEqual(parseRerank("nope", 3), [0, 1, 2]);
});

test("parseFaithfulness: supported / total, the honey example from the notes", () => {
  const t = '{"claims": [{"claim": "Honey is a free sugar", "supported": true},'
    + ' {"claim": "Honey has a lower glycemic index than table sugar", "supported": false}]}';
  const f = parseFaithfulness(t);
  assert.equal(f.score, 0.5);
  assert.deepEqual(f.unsupported, ["Honey has a lower glycemic index than table sugar"]);
  assert.equal(parseFaithfulness("garbage"), null);
  assert.equal(parseFaithfulness('{"claims": []}'), null);
});

test("bm25: rare exact words win, stopwords ignored, light plural stripping", () => {
  const idx = bm25Index([
    { id: "a", text: "Sugar sugar sugar. Sugar is sweet." },
    { id: "b", text: "Maltodextrin is made from starch, not quite sugar." },
    { id: "c", text: "Hearts and lives in the game." },
  ]);
  assert.equal(idx.search("is maltodextrin sugar?")[0].id, "b");   // idf(maltodextrin) >> idf(sugar)
  assert.equal(idx.search("how many hearts")[0].id, "c");           // "hearts" matches "Hearts"
  assert.deepEqual(idx.search("the is a"), []);                      // only stopwords
  assert.ok(idx.idf("maltodextrin") > idx.idf("sugar"));
  assert.deepEqual(terms("The Lives, hearts & glass"), ["live", "heart", "glass"]);
});

test("cosineSim: the worked example from the study notes", () => {
  close(cosineSim([0.6, 0.4, 0.7], [0.5, 0.3, 0.8]), 0.985);
  close(cosineSim([0.8, 0.6, 0], [0.1, 0.3, 0.9]), 0.273);
  assert.equal(cosineSim([0, 0], [1, 1]), 0);
});

test("pipelineConfig: k override, wide never below k", () => {
  assert.deepEqual(pipelineConfig("v2", { k: 8 }), { name: "v2", ...PIPELINES.v2, k: 8, wide: 8 });
  assert.equal(pipelineConfig("v4", { k: 3 }).wide, 20);
  assert.equal(pipelineConfig("nope").name, "v1");
  assert.equal(pipelineConfig("v1", { k: 99 }).k, 5);
});

test("smallTalkKind: whole-message greetings, thanks and goodbyes only", () => {
  for (const q of ["hi", "Hiii", "hello there", "Hey vendor!", "namaste ji 🙏", "good morning", "how are you?"]) assert.equal(smallTalkKind(q), "hello", q);
  for (const q of ["thanks", "Thank you!", "thx", "ok", "got it 👍"]) assert.equal(smallTalkKind(q), "thanks", q);
  for (const q of ["bye", "see you", "Good night"]) assert.equal(smallTalkKind(q), "bye", q);
  for (const q of ["hi, is jaggery sugar?", "how many hearts do I get", "is honey ok", "thanks, what about dates?", "", "hint"]) assert.equal(smallTalkKind(q), null, q);
});

test("isOffTopic: the model's OFF_TOPIC marker or an empty reply", () => {
  assert.equal(isOffTopic("OFF_TOPIC"), true);
  assert.equal(isOffTopic(" off_topic. "), true);
  assert.equal(isOffTopic(""), true);
  assert.equal(isOffTopic("Soak the rice for 20 minutes."), false);
});

test("isDontKnow / cleanAnswer: a refusal behind a playful hook is still a refusal (seen with the jovial prompt)", () => {
  assert.ok(isDontKnow("Ooh, biryani time! 🍛 I don't know that one."));
  assert.equal(cleanAnswer("Ooh, biryani time! 🍛 I don't know that one."), "Ooh, biryani time! 🍛 I don't know that one.");
  assert.ok(!isDontKnow("Busted! 🍯 Honey counts [1]. I don't know that one."));
  assert.equal(cleanAnswer("Busted! 🍯 Honey counts [1]. I don't know that one."), "Busted! 🍯 Honey counts [1].");
});
