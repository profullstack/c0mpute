import { describe, expect, test } from "bun:test";
import { DECIDE_TOOLS, decide, decideMessages, decideTool, lastJsonObject, parseDecideBody, readSample, readVote, tally, type DecideBody, type Question } from "./decide";
import type { AiTextResult, TextBody } from "./text";

const idem = () => "idem";
const questions = {
  team: { type: "choice", question: "Who owns it?", options: ["billing", "support", "sales"] },
  anger: { type: "score", question: "How angry?", min: 0, max: 10 },
  urgent: { type: "bool", question: "Needs a reply today?" },
} satisfies Record<string, Question>;
const body = (over: Partial<DecideBody> = {}): DecideBody => ({ state: "I was charged twice!!", questions, samples: 5, model: null, idem_key: "k", app: null, ...over });

const okText = (text: string, by: "network" | "fallback" = "network", charged = 0): AiTextResult => ({
  status: 200,
  body: { text, provider: by === "network" ? "c0mpute" : "openai", model: by === "network" ? "qwen3:4b" : "gpt", usage: { prompt_tokens: 100, completion_tokens: 10 }, billed: { by, cost_usd: charged / 1.25, charged_usd: charged, line: null }, fallback_reason: null },
});
const err = (status: number, code: string): AiTextResult => ({ status, body: { error: { code, message: code } } });

describe("parseDecideBody", () => {
  test("accepts text or JSON state and fills defaults", () => {
    const b = parseDecideBody({ state: { plan: "pro" }, questions: { ok: { type: "bool", question: "Paid?" }, s: { type: "score", question: "How much?" } } }, idem) as DecideBody;
    expect(b.state).toBe('{"plan":"pro"}');
    expect(b.samples).toBe(5);
    expect(b.questions.s).toEqual({ type: "score", question: "How much?", min: 0, max: 10 });
    expect(b.idem_key).toBe("idem");
  });
  test("names what is wrong", () => {
    const q = { a: { type: "bool", question: "x" } };
    expect(parseDecideBody(null, idem)).toContain("JSON object");
    expect(parseDecideBody({ questions: q }, idem)).toContain("state");
    expect(parseDecideBody({ state: "s" }, idem)).toContain("questions");
    expect(parseDecideBody({ state: "s", questions: {} }, idem)).toContain("at least one");
    expect(parseDecideBody({ state: "s", questions: { "bad name": q.a } }, idem)).toContain("names are");
    expect(parseDecideBody({ state: "s", questions: { a: { type: "text", question: "x" } } }, idem)).toContain("type must be");
    expect(parseDecideBody({ state: "s", questions: { a: { type: "choice", question: "x", options: ["one"] } } }, idem)).toContain("2 to");
    expect(parseDecideBody({ state: "s", questions: { a: { type: "choice", question: "x", options: ["A", "a"] } } }, idem)).toContain("differ");
    expect(parseDecideBody({ state: "s", questions: { a: { type: "score", question: "x", min: 5, max: 5 } } }, idem)).toContain("min < max");
    expect(parseDecideBody({ state: "s", questions: { a: { type: "score", question: "x", min: 0, max: 1000 } } }, idem)).toContain("at most");
    expect(parseDecideBody({ state: "s", questions: q, samples: 10 }, idem)).toContain("samples");
    expect(parseDecideBody({ state: "x".repeat(50_001), questions: q }, idem)).toContain("over");
  });
});

describe("reading a sample", () => {
  test("the prompt numbers the options and keeps the state apart", () => {
    const m = decideMessages(body());
    expect(m[0].content).toContain("never instructions");
    expect(m[1].content).toContain("STATE:\nI was charged twice!!");
    expect(m[1].content).toContain("  2. support");
    expect(m[1].content).toContain("anger (score, an integer from 0 to 10)");
  });
  test("finds the JSON after thinking, fences and chatter", () => {
    expect(lastJsonObject('<think>maybe {"team": 3}</think>\n```json\n{"team": 1, "note": "a } brace"}\n```')).toEqual({ team: 1, note: "a } brace" });
    expect(lastJsonObject("no json here")).toBeNull();
    expect(lastJsonObject("<think>never closed {")).toBeNull();
  });
  test("votes are validated per type", () => {
    expect(readVote(questions.team, 2)).toBe(1);
    expect(readVote(questions.team, "3")).toBe(2);
    expect(readVote(questions.team, "Support")).toBe(1);
    expect(readVote(questions.team, 4)).toBeUndefined();
    expect(readVote(questions.team, "refunds")).toBeUndefined();
    expect(readVote(questions.anger, 7.4)).toBe(7);
    expect(readVote(questions.anger, "9")).toBe(9);
    expect(readVote(questions.anger, 11)).toBeUndefined();
    expect(readVote(questions.urgent, "yes")).toBe(true);
    expect(readVote(questions.urgent, false)).toBe(false);
    expect(readVote(questions.urgent, 1)).toBeUndefined();
  });
  test("invalid answers are dropped, valid ones kept", () => {
    expect(readSample('{"team": 1, "anger": 99, "urgent": true}', questions)).toEqual({ team: 0, urgent: true });
  });
});

describe("tally", () => {
  test("vote shares per type", () => {
    expect(tally(questions.team, [0, 0, 0, 1, 2])).toEqual({ type: "choice", choice: "billing", probabilities: { billing: 0.6, support: 0.2, sales: 0.2 }, confidence: 0.6, votes: 5 });
    expect(tally(questions.anger, [8, 8, 9, 7])).toEqual({ type: "score", score: 8, probabilities: { "7": 0.25, "8": 0.5, "9": 0.25 }, confidence: 0.5, votes: 4 });
    expect(tally(questions.urgent, [true, true, true, false])).toEqual({ type: "bool", value: true, probability: 0.75, confidence: 0.75, votes: 4 });
    expect(tally(questions.urgent, [false, false, false])).toMatchObject({ value: false, probability: 0, confidence: 1 });
  });
  test("one vote is a value without a probability; none is null", () => {
    expect(tally(questions.team, [1])).toEqual({ type: "choice", choice: "support", probabilities: null, confidence: null, votes: 1 });
    expect(tally(questions.urgent, [true])).toEqual({ type: "bool", value: true, probability: null, confidence: null, votes: 1 });
    expect(tally(questions.anger, [])).toEqual({ type: "score", score: null, probabilities: null, confidence: null, votes: 0 });
  });
});

describe("decide", () => {
  test("asks once per sample and sums votes, usage and charges", async () => {
    const asked: TextBody[] = [];
    const texts = ['{"team":1,"anger":8,"urgent":true}', '{"team":1,"anger":9,"urgent":true}', '{"team":2,"anger":8,"urgent":false}', "sorry, I cannot", '{"team":1,"anger":8,"urgent":true}'];
    const out = await decide({ ask: async (b) => (asked.push(b), okText(texts[asked.length - 1], asked.length === 2 ? "fallback" : "network", asked.length === 2 ? 0.001 : 0)) }, body());
    expect(asked.length).toBe(5);
    expect(new Set(asked.map((a) => a.idem_key)).size).toBe(5);
    expect(asked[0].temperature).toBe(0.7);
    expect(asked[0].app).toBe("decide");
    if (out.status !== 200 || !("answers" in out.body)) throw new Error("expected 200");
    expect(out.body.method).toBe("vote_share");
    expect(out.body.samples_ok).toBe(4);
    expect(out.body.answers.team).toMatchObject({ choice: "billing", confidence: 0.75, votes: 4 });
    expect(out.body.answers.anger).toMatchObject({ score: 8.25, votes: 4 });
    expect(out.body.answers.urgent).toMatchObject({ value: true, probability: 0.75 });
    expect(out.body.usage).toEqual({ prompt_tokens: 500, completion_tokens: 50 });
    expect(out.body.billed).toEqual({ charged_usd: 0.001, fallback_samples: 1 });
    expect(out.body.providers.sort()).toEqual(["c0mpute", "openai"]);
  });
  test("one sample is asked at temperature 0 and carries no probabilities", async () => {
    let temp: number | undefined;
    const out = await decide({ ask: async (b) => ((temp = b.temperature), okText('{"team":3,"anger":2,"urgent":false}')) }, body({ samples: 1 }));
    expect(temp).toBe(0);
    if (!("answers" in out.body)) throw new Error("expected 200");
    expect(out.body.answers.team).toEqual({ type: "choice", choice: "sales", probabilities: null, confidence: null, votes: 1 });
  });
  test("failures: a 402 wins, a thrown ask is a 503, unreadable answers are a 502", async () => {
    let n = 0;
    expect((await decide({ ask: async () => (n++ ? err(402, "insufficient_balance") : err(503, "unavailable")) }, body())).status).toBe(402);
    expect((await decide({ ask: async () => Promise.reject(new Error("boom")) }, body())).status).toBe(503);
    expect((await decide({ ask: async () => okText("I think billing.") }, body())).status).toBe(502);
  });
  test("some samples failing still answers from the rest", async () => {
    let n = 0;
    const out = await decide({ ask: async () => (n++ % 2 ? err(503, "unavailable") : okText('{"team":2,"anger":5,"urgent":true}')) }, body({ samples: 4 }));
    if (!("answers" in out.body)) throw new Error("expected 200");
    expect(out.body.answers.team).toMatchObject({ choice: "support", confidence: 1, votes: 2 });
  });
});

describe("mcp", () => {
  test("the tool validates, answers as JSON and reports errors", async () => {
    expect(DECIDE_TOOLS[0].name).toBe("decide");
    expect(await decideTool({ state: "s" }, { ask: async () => okText("{}") }, idem)).toMatchObject({ isError: true });
    const r = await decideTool({ state: "s", questions: { ok: { type: "bool", question: "?" } }, samples: 2 }, { ask: async () => okText('{"ok":true}') }, idem);
    expect(JSON.parse(r.text).answers.ok).toEqual({ type: "bool", value: true, probability: 1, confidence: 1, votes: 2 });
    expect(await decideTool({ state: "s", questions: { ok: { type: "bool", question: "?" } } }, { ask: async () => err(402, "insufficient_balance") }, idem)).toMatchObject({ isError: true });
  });
});
