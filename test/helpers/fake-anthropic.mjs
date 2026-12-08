// Fake Anthropic SDK (llm.ts imports it even when another provider is selected).
import { calls, fakeReply, kindOf } from "./fake-llm.mjs";

export default class Anthropic {
  constructor() {
    this.beta = {
      messages: {
        async create(params) {
          const kind = kindOf(params.system);
          calls.push({ kind, params });
          return { stop_reason: "end_turn", model: params.model, content: [{ type: "text", text: fakeReply(kind, params.messages[0].content) }] };
        },
      },
    };
  }
}
