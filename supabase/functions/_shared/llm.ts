// One small interface over the LLM provider, chosen by Edge Function secrets:
//   LLM_PROVIDER = "openai" (default) | "sarvam" | "anthropic" | "gemini"
//   LLM_MODEL    = model for rewrite / rerank / answer (defaults below: small, cheap models)
//   JUDGE_MODEL  = model for the eval's faithfulness judge (defaults to LLM_MODEL)
//   OPENAI_API_KEY | SARVAM_API_KEY | ANTHROPIC_API_KEY | GEMINI_API_KEY
// Keys live only in Supabase secrets — never in the browser or the repo.
// OpenAI and Sarvam share one code path (scripts/llm-chat.mjs-compatible request shape).

import Anthropic from "npm:@anthropic-ai/sdk";
import { chatCompletion, DEFAULT_MODELS } from "./llm-chat.js";

export type Effort = "low" | "medium" | "high";
export type Role = "rewrite" | "rerank" | "answer" | "general" | "judge";
export interface CompleteOpts {
  role?: Role;
  system: string;
  prompt: string;
  effort?: Effort;
}
export interface CompleteResult {
  text: string;
  model: string;
  refused: boolean;
  usage?: unknown;
}

const PROVIDER = (Deno.env.get("LLM_PROVIDER") ?? "openai").toLowerCase();
const MODEL = Deno.env.get("LLM_MODEL") ?? DEFAULT_MODELS[PROVIDER] ?? "gpt-5.4-nano";
const JUDGE_MODEL = Deno.env.get("JUDGE_MODEL") ?? MODEL;

export const llmInfo = () => ({ provider: PROVIDER, model: MODEL, judgeModel: JUDGE_MODEL });

let anthropic: Anthropic | null = null;

async function viaAnthropic(o: CompleteOpts, model: string): Promise<CompleteResult> {
  anthropic ??= new Anthropic({ apiKey: Deno.env.get("ANTHROPIC_API_KEY") });
  // Server-side refusal fallback: if the model declines, the API retries on a fallback model in the same call.
  const params = {
    model,
    max_tokens: 16000,
    system: o.system,
    messages: [{ role: "user" as const, content: o.prompt }],
    output_config: { effort: o.effort ?? "low" },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
  };
  // deno-lint-ignore no-explicit-any
  const res: any = await anthropic.beta.messages.create(params as any);
  if (res.stop_reason === "refusal") return { text: "", model: res.model ?? model, refused: true, usage: res.usage };
  // deno-lint-ignore no-explicit-any
  const text = (res.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("").trim();
  return { text, model: res.model ?? model, refused: false, usage: res.usage };
}

async function viaGemini(o: CompleteOpts, model: string): Promise<CompleteResult> {
  const key = Deno.env.get("GEMINI_API_KEY");
  if (!key) throw new Error("GEMINI_API_KEY is not set");
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: o.system }] },
        contents: [{ role: "user", parts: [{ text: o.prompt }] }],
        generationConfig: { maxOutputTokens: 8192 },
      }),
    },
  );
  if (!res.ok) throw new Error(`Gemini ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const cand = data?.candidates?.[0];
  if (!cand || cand.finishReason === "SAFETY") return { text: "", model, refused: true };
  // deno-lint-ignore no-explicit-any
  const text = (cand.content?.parts ?? []).map((p: any) => p.text ?? "").join("").trim();
  return { text, model, refused: false, usage: data?.usageMetadata };
}

export function complete(o: CompleteOpts): Promise<CompleteResult> {
  const model = o.role === "judge" ? JUDGE_MODEL : MODEL;
  if (PROVIDER === "anthropic") return viaAnthropic(o, model);
  if (PROVIDER === "gemini") return viaGemini(o, model);
  const key = Deno.env.get(PROVIDER === "sarvam" ? "SARVAM_API_KEY" : "OPENAI_API_KEY") ?? "";
  return chatCompletion({ provider: PROVIDER, apiKey: key, model, system: o.system, prompt: o.prompt });
}
