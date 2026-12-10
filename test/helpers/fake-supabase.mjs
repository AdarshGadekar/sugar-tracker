// Just enough of supabase-js for the Edge Function flow tests: auth.getUser, the RAG RPCs, trace inserts and reads,
// backed by the real knowledge/*.md chunks and the toy embedding.
import { readdirSync, readFileSync } from "node:fs";
import { chunkMarkdown, embedText } from "../../supabase/functions/_shared/rag-core.js";
import { cosine, fakeEmbed } from "./fake-embed.mjs";

const dir = new URL("../../knowledge/", import.meta.url);
const CHUNKS = readdirSync(dir).filter((f) => f.endsWith(".md"))
  .flatMap((f) => chunkMarkdown(readFileSync(new URL(f, dir), "utf8"), { doc: f.replace(/\.md$/, "") }))
  .map((c) => ({ ...c, vec: fakeEmbed(embedText(c)) }));

export const state = { traces: [], usage: new Map(), rpcCalls: [] };
globalThis.__fakeDb = state;

const row = ({ vec, ...c }) => c;

export function createClient() {
  return {
    auth: {
      async getUser(token) {
        return token === "good-user-token" ? { data: { user: { id: "u1" } }, error: null } : { data: { user: null }, error: { message: "bad jwt" } };
      },
    },
    async rpc(name, args) {
      state.rpcCalls.push(name);
      if (name === "rag_take_quota") {
        const n = (state.usage.get(args.p_user) ?? 0) + 1;
        state.usage.set(args.p_user, n);
        return { data: n <= args.p_limit, error: null };
      }
      if (name === "match_chunks_vector") {
        const data = CHUNKS.map((c) => ({ ...row(c), similarity: cosine(c.vec, args.query_embedding) }))
          .sort((a, b) => b.similarity - a.similarity).slice(0, args.match_count);
        return { data, error: null };
      }
      if (name === "match_chunks_keyword") {
        const words = new Set(String(args.query_text).toLowerCase().match(/[a-z0-9]{4,}/g) ?? []);
        const data = CHUNKS.map((c) => ({ ...row(c), rank: [...words].filter((w) => embedText(c).toLowerCase().includes(w)).length }))
          .filter((r) => r.rank > 0).sort((a, b) => b.rank - a.rank || (a.id < b.id ? -1 : 1)).slice(0, args.match_count);
        return { data, error: null };
      }
      return { data: null, error: { message: `unknown rpc ${name}` } };
    },
    from(table) {
      return {
        // read: select(...).gte(col, v).eq(col, v).order(col, { ascending }).limit(n), awaited
        select() {
          const rows = table === "rag_traces" ? [...state.traces] : [];
          const filters = [];
          let order = null, limit = Infinity;
          const q = {
            gte: (c, v) => (filters.push((r) => r[c] >= v), q),
            eq: (c, v) => (filters.push((r) => r[c] === v), q),
            order: (c, o = {}) => ((order = { c, asc: o.ascending !== false }), q),
            limit: (n) => ((limit = n), q),
            then(res, rej) {
              let out = rows.filter((r) => filters.every((f) => f(r)));
              if (order) out.sort((a, b) => (a[order.c] < b[order.c] ? -1 : a[order.c] > b[order.c] ? 1 : 0) * (order.asc ? 1 : -1));
              return Promise.resolve({ data: out.slice(0, limit), error: null }).then(res, rej);
            },
          };
          return q;
        },
        // supports both `await insert(row)` and `insert(row).select("id").single()`
        insert(r) {
          const id = state.traces.length + 1;
          if (table === "rag_traces") state.traces.push({ id, ...r });
          const done = Promise.resolve({ error: null });
          return Object.assign(done, { select: () => ({ single: async () => ({ data: { id }, error: null }) }) });
        },
      };
    },
  };
}
