// Fake LLM behaviour, keyed on which system prompt was sent. Shared by the fake fetch (OpenAI/Sarvam)
// and the fake Anthropic SDK. Every call is recorded in globalThis.__llmCalls.
import { ANSWER_SYSTEM, FAITHFULNESS_SYSTEM, GENERAL_SYSTEM, REWRITE_SYSTEM, RERANK_SYSTEM } from "../../supabase/functions/_shared/rag-core.js";

export const calls = (globalThis.__llmCalls ??= []);

export function kindOf(system) {
  return system === REWRITE_SYSTEM ? "rewrite" : system === RERANK_SYSTEM ? "rerank"
    : system === ANSWER_SYSTEM ? "answer" : system === FAITHFULNESS_SYSTEM ? "judge"
    : system === GENERAL_SYSTEM ? "general" : "unknown";
}

export function fakeReply(kind, prompt) {
  if (kind === "rewrite") return '{"standalone": "Does honey count as sugar?", "variants": ["honey free sugar", "is honey allowed"]}';
  if (kind === "rerank") {
    const n = (prompt.match(/^\[\d+\]/gm) ?? []).length;
    return JSON.stringify({ ranking: [...Array(n).keys()].map((i) => n - i) }); // reverse order
  }
  if (kind === "answer") return "Yep, that counts as sugar, friend [1]. Read labels carefully [2].";
  if (kind === "general") return /cricket|capital/i.test(prompt) ? "OFF_TOPIC" : "Simmer rice in milk with cardamom; stir in mashed banana for sweetness.";
  if (kind === "judge") return '{"claims": [{"claim": "It counts as sugar", "supported": true}, {"claim": "Labels matter", "supported": false}]}';
  return "?";
}

/** A fetch() stand-in for OpenAI-style chat completions. */
export async function fakeFetch(url, init) {
  const body = JSON.parse(init.body);
  const system = body.messages[0].content, prompt = body.messages[1].content;
  const kind = kindOf(system);
  calls.push({ kind, url, headers: init.headers, params: body });
  return new Response(JSON.stringify({
    model: body.model,
    choices: [{ finish_reason: "stop", message: { role: "assistant", content: fakeReply(kind, prompt) } }],
    usage: { prompt_tokens: 100, completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 0 } },
  }), { status: 200, headers: { "content-type": "application/json" } });
}
