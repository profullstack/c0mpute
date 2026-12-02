// Summaries for profullstack.summarize, pure apart from what it is given:
// the c0mpute leg (the network, called by the caller's code) and the
// fallback router (lib/ai/fallback.ts) that tries it first and the paid
// providers after it (house rule 2026-11-30).

import type { AiFallback, AiMessage, C0mputeAnswer } from "../../ai/fallback";

export const SUMMARY_SYSTEM =
  "You summarize one article or podcast episode for a reader. Write 4 to 7 short bullet points covering what it says, then one line on who it is for. Use only facts from the text; do not invent numbers, quotes or claims. Plain language, no hype, no em dashes.";

export function summaryMessages(text: string, o: { title?: string; focus?: string }): AiMessage[] {
  return [
    { role: "system", content: SUMMARY_SYSTEM },
    { role: "user", content: `${o.title ? `Title: ${o.title}\n` : ""}${o.focus ? `Focus on: ${o.focus}\n` : ""}\nText:\n${text}` },
  ];
}

export type C0mputeLeg = (messages: AiMessage[], limits: { firstTokenMs: number; deadline: number }) => Promise<C0mputeAnswer>;

export async function summarizeWith(ai: AiFallback, leg: C0mputeLeg, text: string, o: { title?: string; focus?: string } = {}) {
  const messages = summaryMessages(text, o);
  const r = await ai.run((limits) => leg(messages, limits), { messages, maxTokens: 700, feature: "tools-summarize" });
  return { text: r.text.replace(/<think>[\s\S]*?<\/think>/g, "").trim(), provider: r.provider, model: r.model };
}
