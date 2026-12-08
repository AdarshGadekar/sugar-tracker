// Chunk knowledge/*.md and load it into Supabase (via the kb-ingest Edge Function).
//
//   npm run rag:chunks            # dry run: print the chunks, touch nothing
//   npm run rag:ingest            # embed new/changed chunks, delete removed ones
//
// Needs SUPABASE_URL and RAG_INGEST_SECRET in .env for the real run.
import { readdirSync, readFileSync } from "node:fs";
import { chunkMarkdown, hashText, embedText } from "../supabase/functions/_shared/rag-core.js";
import { loadEnv, need, functionUrl } from "./rag-env.mjs";

const dir = new URL("../knowledge/", import.meta.url);
const docs = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
const chunks = docs.flatMap((f) =>
  chunkMarkdown(readFileSync(new URL(f, dir), "utf8"), { doc: f.replace(/\.md$/, "") })
    .map((c) => ({ ...c, hash: hashText(embedText(c)) })));

if (process.argv.includes("--dry-run")) {
  for (const c of chunks) console.log(`${c.id.padEnd(58)} ${String(c.content.length).padStart(4)} chars  ${c.hash}`);
  console.log(`\n${chunks.length} chunks from ${docs.length} docs. Nothing was sent.`);
  process.exit(0);
}

const env = loadEnv();
need(env, "SUPABASE_URL", "RAG_INGEST_SECRET");
const url = functionUrl(env, "kb-ingest");

async function call(body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-ingest-secret": env.RAG_INGEST_SECRET },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${body.mode} failed (${res.status}): ${data.error ?? "no details"}`);
  return data;
}

const { need: changed } = await call({ mode: "diff", chunks: chunks.map(({ id, hash }) => ({ id, hash })) });
console.log(`${chunks.length} chunks, ${changed.length} new or changed.`);
const todo = chunks.filter((c) => changed.includes(c.id));
for (let i = 0; i < todo.length; i += 4) {
  const batch = todo.slice(i, i + 4);
  await call({ mode: "upsert", chunks: batch });
  console.log(`  embedded ${Math.min(i + 4, todo.length)}/${todo.length}`);
}
const { deleted } = await call({ mode: "prune", docs: docs.map((f) => f.replace(/\.md$/, "")), keep: chunks.map((c) => c.id), all_docs: true });
console.log(deleted.length ? `Deleted ${deleted.length} stale chunks: ${deleted.join(", ")}` : "No stale chunks.");
console.log("Done.");
