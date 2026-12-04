import { describe, expect, test } from "bun:test";
import { API_CORS, apiPreflight, withApiCors } from "./api-cors";

describe("api cors", () => {
  test("any origin may call, and credentials are never allowed", () => {
    expect(API_CORS["access-control-allow-origin"]).toBe("*");
    expect(Object.keys(API_CORS)).not.toContain("access-control-allow-credentials");
    expect(API_CORS["access-control-allow-headers"]).toContain("authorization");
  });

  test("the preflight is an empty 204 carrying the headers", async () => {
    const res = apiPreflight();
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-methods")).toContain("POST");
    expect(await res.text()).toBe("");
  });

  test("a response keeps its status, body and own headers", async () => {
    const res = withApiCors(new Response('{"ok":true}', { status: 402, headers: { "content-type": "application/json", "retry-after": "10" } }));
    expect(res.status).toBe(402);
    expect(res.headers.get("retry-after")).toBe("10");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.json()).toEqual({ ok: true });
  });

  test("a stream is passed through unread", async () => {
    const body = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("data: one\n\n"));
        c.close();
      },
    });
    const res = withApiCors(new Response(body, { headers: { "content-type": "text/event-stream" } }));
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(await res.text()).toBe("data: one\n\n");
  });

  test("an immutable response is rebuilt instead of throwing", async () => {
    const frozen = Response.redirect("https://c0mpute.com/x", 302);
    const res = withApiCors(frozen);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://c0mpute.com/x");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });
});
