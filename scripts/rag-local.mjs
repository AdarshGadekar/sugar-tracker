// Local RAG runner: the SAME pipeline as the Supabase function (supabase/functions/_shared/rag-pipeline.js),
// with local stand-ins for the hosted parts, so you can learn and evaluate without deploying anything:
//
//   hosted (Supabase)                       local (this file)
//   gte-small inside Edge Functions    →    OpenAI text-embedding-3-small (1536 dims)
//   pgvector cosine search             →    in-memory cosine over all chunks
//   Postgres full-text search          →    BM25 (rag-core.js)
//   llm.ts                             →    llm-chat.js (OpenAI or Sarvam)
//
// Chunk embeddings are cached in rag-eval/.local-index.json (git-ignored) and only recomputed
// when a chunk's text changes.
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { bm25Index, chunkMarkdown, cosineSim, embedText, hashText } from "../supabase/functions/_shared/rag-core.js";
import { chatCompletion, DEFAULT_MODELS } from "../supabase/functions/_shared/llm-chat.js";

export const EMBED_MODEL = "text-embedding-3-small";
const INDEX_FILE = new URL("../rag-eval/.local-index.json", import.meta.url);

export function loadChunks() {
  const dir = new URL("../knowledge/", import.meta.url);
  return readdirSync(dir).filter((f) => f.endsWith(".md")).sort()
    .flatMap((f) => chunkMarkdown(readFileSync(new URL(f, dir), "utf8"), { doc: f.replace(/\.md$/, "") }))
    .map((c) => ({ ...c, hash: hashText(embedText(c)) }));
}

async function openaiEmbed(apiKey, inputs) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch("https://api.openai.com/v1/embeddings", {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: EMBED_MODEL, input: inputs }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) return { vectors: data.data.sort((a, b) => a.index - b.index).map((d) => d.embedding), tokens: data.usage?.total_tokens ?? 0 };
    if ((res.status === 429 || res.status >= 500) && attempt < 2) { await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt)); continue; }
    throw new Error(`OpenAI embeddings ${res.status}: ${data?.error?.message ?? "no details"}`);
  }
}

/**
 * @param {object} o
 * @param {Record<string,string>} o.env          OPENAI_API_KEY (embeddings) + the chat provider's key
 * @param {"openai"|"sarvam"} [o.provider]
 * @param {string} [o.model]                      chat model for rewrite / rerank / answer
 * @param {string} [o.judgeModel]                 chat model for the faithfulness judge
 */
export async function createLocalRag({ env, provider = "openai", model, judgeModel, log = () => {} }) {
  if (!env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is needed for embeddings (set it in .env).");
  const chatKey = provider === "sarvam" ? env.SARVAM_API_KEY : env.OPENAI_API_KEY;
  if (!chatKey) throw new Error(`${provider === "sarvam" ? "SARVAM_API_KEY" : "OPENAI_API_KEY"} is not set in .env.`);
  model ??= DEFAULT_MODELS[provider];
  judgeModel ??= model;

  const usage = { embedTokens: 0, byModel: {} };
  const addUsage = (m, u) => {
    if (!u) return;
    const x = (usage.byModel[m] ??= { calls: 0, input: 0, output: 0 });
    x.calls++; x.input += u.input; x.output += u.output;
  };

  // ---------- index: chunks + cached embeddings ----------
  const chunks = loadChunks();
  let cache = {};
  try { cache = JSON.parse(readFileSync(INDEX_FILE, "utf8")); } catch { /* first run */ }
  if (cache.model !== EMBED_MODEL) cache = { model: EMBED_MODEL, vectors: {} };
  const todo = chunks.filter((c) => cache.vectors[c.id]?.hash !== c.hash);
  if (todo.length) {
    log(`Embedding ${todo.length} new/changed chunks with ${EMBED_MODEL}…`);
    const { vectors, tokens } = await openaiEmbed(env.OPENAI_API_KEY, todo.map(embedText));
    usage.embedTokens += tokens;
    todo.forEach((c, i) => { cache.vectors[c.id] = { hash: c.hash, v: vectors[i] }; });
    for (const id of Object.keys(cache.vectors)) if (!chunks.some((c) => c.id === id)) delete cache.vectors[id];
    mkdirSync(new URL("./", INDEX_FILE), { recursive: true });
    writeFileSync(INDEX_FILE, JSON.stringify(cache));
  }
  const vecOf = new Map(chunks.map((c) => [c.id, cache.vectors[c.id].v]));
  const bm25 = bm25Index(chunks.map((c) => ({ id: c.id, text: embedText(c) })));
  const byId = new Map(chunks.map((c) => [c.id, c]));
  const row = ({ hash, ...c }) => c;

  // Query embeddings are cached in memory (the eval asks the same questions across configs).
  const qCache = new Map();
  const deps = {
    async embed(text) {
      if (!qCache.has(text)) {
        const { vectors, tokens } = await openaiEmbed(env.OPENAI_API_KEY, [text]);
        usage.embedTokens += tokens;
        qCache.set(text, vectors[0]);
      }
      return qCache.get(text);
    },
    async vectorSearch(vector, n) {
      return chunks.map((c) => ({ ...row(c), similarity: cosineSim(vector, vecOf.get(c.id)) }))
        .sort((a, b) => b.similarity - a.similarity).slice(0, n);
    },
    async keywordSearch(text, n) {
      return bm25.search(text, n).map((h) => ({ ...row(byId.get(h.id)), rank: h.score }));
    },
    async complete({ role, system, prompt }) {
      const m = role === "judge" ? judgeModel : model;
      const r = await chatCompletion({ provider, apiKey: chatKey, model: m, system, prompt });
      addUsage(r.model ?? m, r.usage);
      return r;
    },
  };
  return { deps, chunks, usage, info: { provider, model, judgeModel, embedModel: EMBED_MODEL } };
}

export const indexExists = () => existsSync(INDEX_FILE);
