// OpenAI-style chat completions for OpenAI and Sarvam. Plain fetch, so it runs in both
// Deno (Edge Functions) and Node (local scripts) with no packages.
//
// Defaults are the small, cheap models (checked against both APIs on 2026-12-04):
//   openai: gpt-5.4-nano with reasoning off (reasoning_effort "none")
//   sarvam: sarvam-105b with reasoning off (reasoning_effort null). Older sarvam-m / sarvam-30b are deprecated.

export const DEFAULT_MODELS = { openai: "gpt-5.4-nano", sarvam: "sarvam-105b" };

const ENDPOINTS = {
  openai: "https://api.openai.com/v1/chat/completions",
  sarvam: "https://api.sarvam.ai/v1/chat/completions",
};

/**
 * @returns {Promise<{ text: string, model: string, refused: boolean, usage: { input: number, output: number, reasoning: number } | null }>}
 */
// temperature 0: answers come from the passages, so we want the most predictable wording, not variety.
export async function chatCompletion({ provider = "openai", apiKey, model, system, prompt, maxTokens = 2000, temperature = 0, fetchImpl = fetch }) {
  const url = ENDPOINTS[provider];
  if (!url) throw new Error(`Unknown provider ${provider}`);
  if (!apiKey) throw new Error(`No API key for ${provider}`);
  const messages = [{ role: "system", content: system }, { role: "user", content: prompt }];
  const body = provider === "sarvam"
    ? { model, messages, max_tokens: maxTokens, temperature, reasoning_effort: null }
    : { model, messages, max_completion_tokens: maxTokens, temperature, ...(/^gpt-5/.test(model) ? { reasoning_effort: "none" } : {}) };

  let res, data;
  for (let attempt = 0; attempt < 3; attempt++) {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
    });
    data = await res.json().catch(() => ({}));
    if (res.status !== 429 && res.status < 500) break;
    await new Promise((r) => setTimeout(r, 800 * 2 ** attempt));   // retry rate limits / server errors
  }
  if (!res.ok) {
    const msg = data?.error?.message ?? JSON.stringify(data).slice(0, 200);
    throw new Error(`${provider} ${res.status}: ${msg}`);
  }
  const choice = data.choices?.[0];
  const u = data.usage;
  const usage = u ? { input: u.prompt_tokens ?? 0, output: u.completion_tokens ?? 0, reasoning: u.completion_tokens_details?.reasoning_tokens ?? 0 } : null;
  const refused = !!choice?.message?.refusal || choice?.finish_reason === "content_filter";
  return { text: (choice?.message?.content ?? "").trim(), model: data.model ?? model, refused, usage };
}
