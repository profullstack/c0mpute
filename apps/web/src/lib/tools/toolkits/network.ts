// What the network toolkits need from the server, passed in so the
// executors stay pure (./server.ts wires the real ones; tests pass fakes).

export type NetworkUser = { id: string; coinpay_sub: string | null };

export type AskBody = { prompt: string; system?: string; model?: string | null; max_tokens: number };
export type AskAnswer = { text: string; model: string; provider: string; billed: unknown };

export type SummaryAnswer = { text: string; provider: string; model: string };

export type NetworkDeps = {
  /** Live model ids on the network. */
  models: () => Promise<string[]>;
  /** Does this model take tool calls? */
  supportsTools: (model: string) => boolean;
  /** Network status (aggregator payload, nodes summary). */
  status: () => Promise<unknown>;
  /** One answer billed to the person (the /api/v1/ai/text path). */
  ask: (user: NetworkUser, body: AskBody) => Promise<AskAnswer>;
  /** A house-paid summary: c0mpute first with a short timeout, then a paid fallback (house rule). */
  summarize: (text: string, o: { title?: string; focus?: string; signal?: AbortSignal }) => Promise<SummaryAnswer>;
};
