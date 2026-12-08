// Where "Ask the vendor" questions go.
//
//   On localhost, served by `npm run rag:serve`  → the local RAG server (/local-rag/*): real models, local
//                                                  traces, runtime checks, monitor at /local-rag/monitor.
//                                                  Works with or without ?mock (sign-in stays whatever the
//                                                  page uses: the mock, or your real Supabase account).
//   Anywhere else (or localhost under another static server, where /local-rag/* is a 404)
//                                               → the Supabase Edge Function "ask-vendor" + rag_feedback().
//
// Both return the same shapes, so chat.js doesn't care which one answered.

export const isLocalHost = () => /^(localhost|127\.0\.0\.1)$/.test(location.hostname);

export function createRagClient(supabase) {
  const local = isLocalHost();
  let localServer = local ? null : false;   // null = not checked yet, true/false once known

  async function post(path, body) {
    const res = await fetch(`/local-rag/${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    if (res.status === 404 && localServer === null) { localServer = false; return null; }   // not rag:serve
    localServer = true;
    const data = await res.json().catch(() => ({}));
    return res.ok ? { data, error: null } : { data: null, error: { message: data.error, context: { status: res.status, json: async () => data } } };
  }

  return {
    /** -> { data: { trace_id, answered, answer, passages, sources, checks }, error } */
    async ask(body) {
      if (localServer !== false) {
        try {
          const r = await post("ask", body);
          if (r) return r;
        } catch {
          if (localServer) return { data: null, error: { message: "Local RAG server isn't running (npm run rag:serve)." } };
          localServer = false;
        }
      }
      return supabase.functions.invoke("ask-vendor", { body });
    },

    /** 👍 / 👎. Local traces have uuid ids; Supabase traces have numeric ids. */
    async feedback(traceId, value, reason = null) {
      if (typeof traceId === "string" && localServer) {
        try {
          const r = await post("feedback", { trace_id: traceId, value, reason });
          return r ?? { error: { message: "not found" } };
        } catch (e) { return { error: { message: String(e) } }; }
      }
      return supabase.rpc("rag_feedback", { p_trace: traceId, p_value: value, p_reason: reason });
    },
  };
}
