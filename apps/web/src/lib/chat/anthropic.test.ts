import { describe, expect, test } from "bun:test";
import { chatStreamToMessages, countTokens, errorFromChat, fromChatCompletion, mapModel, messageToSse, toChatCompletions } from "./anthropic";

const stream = (s: string) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      // Split mid-line on purpose: the parser must buffer.
      const b = new TextEncoder().encode(s);
      c.enqueue(b.slice(0, 37));
      c.enqueue(b.slice(37));
      c.close();
    },
  });

async function events(r: ReadableStream<Uint8Array>) {
  const text = await new Response(r).text();
  return text
    .split("\n\n")
    .filter(Boolean)
    .map((ev) => {
      const [e, d] = ev.split("\n");
      return { event: e!.slice(7), data: JSON.parse(d!.slice(6)) };
    });
}

describe("mapModel", () => {
  test("claude tiers go to the router, c0mpute ids pass through", () => {
    expect(mapModel("claude-3-5-haiku-20241022")).toBe("auto:fast");
    expect(mapModel("claude-sonnet-4-5")).toBe("auto:standard");
    expect(mapModel("claude-opus-4-1")).toBe("auto:high");
    expect(mapModel("qwen2.5-coder:14b")).toBe("qwen2.5-coder:14b");
    expect(mapModel("auto:max")).toBe("auto:max");
    expect(mapModel(undefined)).toBe("auto");
  });
});

describe("toChatCompletions", () => {
  test("system, text, tool use and tool results become OpenAI messages", () => {
    const r = toChatCompletions({
      model: "claude-sonnet-4-5",
      max_tokens: 1024,
      system: [{ type: "text", text: "be brief" }],
      stream: true,
      stop_sequences: ["END"],
      messages: [
        { role: "user", content: "list files" },
        { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Running ls." }, { type: "tool_use", id: "toolu_1", name: "bash", input: { cmd: "ls" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "a.txt" }] }, { type: "text", text: "now cat it" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "xx" } }] },
      ],
      tools: [{ name: "bash", description: "run", input_schema: { type: "object", properties: { cmd: { type: "string" } } } }, { type: "web_search_20250305", name: "web_search" }],
      tool_choice: { type: "any", disable_parallel_tool_use: true },
    });
    expect(r).toMatchObject({ model: "auto:standard", stream: true, max_tokens: 1024, stop: ["END"], plugins: false, mosh: false, tool_choice: "required", parallel_tool_calls: false, stream_options: { include_usage: true } });
    expect(r.messages).toEqual([
      { role: "system", content: "be brief" },
      { role: "user", content: "list files" },
      { role: "assistant", content: "Running ls.", tool_calls: [{ id: "toolu_1", type: "function", function: { name: "bash", arguments: '{"cmd":"ls"}' } }] },
      { role: "tool", tool_call_id: "toolu_1", content: "a.txt" },
      { role: "user", content: expect.stringContaining("now cat it") },
    ]);
    expect((r.messages as { content: string }[])[4]!.content).toContain("read text only");
    // Only the client tool; the hosted web_search tool has no equivalent.
    expect(r.tools).toEqual([{ type: "function", function: { name: "bash", description: "run", parameters: { type: "object", properties: { cmd: { type: "string" } } } } }]);
  });

  test("tool_choice variants and error results", () => {
    const base = { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "boom", is_error: true }] }], tools: [{ name: "f", input_schema: { type: "object" } }] };
    expect(toChatCompletions({ ...base, tool_choice: { type: "tool", name: "f" } }).tool_choice).toEqual({ type: "function", function: { name: "f" } });
    expect(toChatCompletions(base).tool_choice).toBe("auto");
    expect(toChatCompletions(base).messages).toEqual([{ role: "tool", tool_call_id: "t", content: "ERROR: boom" }]);
  });

  test("bad requests", () => {
    expect(() => toChatCompletions(null)).toThrow(/JSON object/);
    expect(() => toChatCompletions({ messages: [] })).toThrow(/at least one/);
    expect(() => toChatCompletions({ messages: [{ role: "system", content: "x" }] })).toThrow(/role/);
  });
});

describe("responses", () => {
  test("a completion with text and a tool call", () => {
    const m = fromChatCompletion(
      { model: "qwen3:8b", choices: [{ message: { content: "ok", tool_calls: [{ id: "call_1", function: { name: "bash", arguments: '{"cmd":"pwd"}' } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 4 } },
      "claude-sonnet-4-5",
    );
    expect(m).toMatchObject({ type: "message", role: "assistant", model: "qwen3:8b", stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 4 } });
    expect(m.content).toEqual([{ type: "text", text: "ok" }, { type: "tool_use", id: "call_1", name: "bash", input: { cmd: "pwd" } }]);
    expect(String(m.id)).toStartWith("msg_");
  });

  test("finish reasons", () => {
    expect(fromChatCompletion({ choices: [{ message: { content: "x" }, finish_reason: "length" }] }, "m").stop_reason).toBe("max_tokens");
    expect(fromChatCompletion({ choices: [{ message: { content: "x" }, finish_reason: "stop" }] }, "m").stop_reason).toBe("end_turn");
  });

  test("errors keep their status in Anthropic's envelope", async () => {
    const r = await errorFromChat(new Response(JSON.stringify({ error: { message: "rate limit: too many chats this hour", code: 429 } }), { status: 429 }));
    expect(r.status).toBe(429);
    expect(await r.json()).toEqual({ type: "error", error: { type: "rate_limit_error", message: "rate limit: too many chats this hour" } });
    const u = await errorFromChat(new Response("Unauthorized", { status: 401 }));
    expect(((await u.json()) as { error: { type: string } }).error.type).toBe("authentication_error");
  });
});

describe("streaming", () => {
  test("text then a tool call, with comments as pings and usage at the end", async () => {
    const chunks = [
      ": stats queued",
      `data: ${JSON.stringify({ object: "chat.completion.chunk", model: "qwen3:8b", choices: [{ delta: { role: "assistant", content: "Hel" } }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "lo" } }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_9", function: { name: "bash", arguments: '{"cmd":' } }] } }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"ls"}' } }] } }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}`,
      `data: ${JSON.stringify({ object: "c0mpute.run", id: "run_x" })}`,
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 5 } })}`,
      "data: [DONE]",
      "",
    ].join("\n\n");
    const ev = await events(chatStreamToMessages(stream(chunks), "claude-sonnet-4-5"));
    expect(ev.map((e) => e.event)).toEqual(["ping", "message_start", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
    expect(ev[1]!.data.message.model).toBe("qwen3:8b");
    expect(ev[3]!.data.delta).toEqual({ type: "text_delta", text: "Hel" });
    expect(ev[6]!.data).toMatchObject({ index: 1, content_block: { type: "tool_use", id: "call_9", name: "bash" } });
    expect(ev[7]!.data.delta.partial_json + ev[8]!.data.delta.partial_json).toBe('{"cmd":"ls"}');
    expect(ev[10]!.data).toMatchObject({ delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } });
  });

  test("an upstream error mid-stream becomes an error event", async () => {
    const ev = await events(chatStreamToMessages(stream(`data: ${JSON.stringify({ choices: [{ delta: { content: "a" } }] })}\n\ndata: ${JSON.stringify({ error: { message: "node lost" } })}\n\n`), "m"));
    expect(ev.at(-1)).toMatchObject({ event: "error", data: { error: { message: "node lost" } } });
  });

  test("a stream that ends without [DONE] still closes the message", async () => {
    const ev = await events(chatStreamToMessages(stream(`data: ${JSON.stringify({ choices: [{ delta: { content: "a" }, finish_reason: "length" }] })}\n\n`), "m"));
    expect(ev.at(-2)).toMatchObject({ event: "message_delta", data: { delta: { stop_reason: "max_tokens" } } });
    expect(ev.at(-1)!.event).toBe("message_stop");
  });

  test("a JSON answer replays as stream events", async () => {
    const m = fromChatCompletion({ choices: [{ message: { content: "hi", tool_calls: [{ id: "c", function: { name: "f", arguments: "{}" } }] } }] }, "m");
    const ev = await events(stream(messageToSse(m)));
    expect(ev.map((e) => e.event)).toEqual(["message_start", "content_block_start", "content_block_delta", "content_block_stop", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
  });
});

test("countTokens estimates", () => {
  expect(countTokens({ messages: [{ role: "user", content: "x".repeat(400) }] })).toBeGreaterThan(90);
  expect(countTokens(null)).toBe(1);
});
