import { describe, expect, test } from "bun:test";
import { gateGeneration } from "./adult";
import { describeVideoProgress, MAX_WAIT_S, parseVideoCommand, parseVideoRequest, preferWait, upstreamVideoBody, videoPollOutcome, videoRequestBody } from "./videos";

describe("videos", () => {
  test("defaults to Wan 2.2 5B (a 30 s clip upstream), text only", () => {
    expect(parseVideoRequest({ prompt: " a lighthouse at dusk " })).toEqual({ prompt: "a lighthouse at dusk", model: "wan2.2-ti2v-5b" });
    expect(parseVideoRequest({ prompt: "x", seconds: 15, vertical: true })).toEqual({ prompt: "x", model: "wan2.2-ti2v-5b", seconds: 15, vertical: true });
    expect(parseVideoRequest({ prompt: "x", seconds: 999 })).toMatchObject({ seconds: 60 });
    expect(parseVideoRequest({ prompt: "x", seconds: 1 })).toMatchObject({ seconds: 5 });
    expect(typeof parseVideoRequest({ prompt: "x", seconds: "long" })).toBe("string");
    expect(parseVideoRequest({ prompt: "x", vertical: "yes" })).not.toHaveProperty("vertical");
    expect(typeof parseVideoRequest({ prompt: "x", model: "sora" })).toBe("string");
    // Adult clips on the default model go to the GPU model; an explicit 5B stays; the env override wins.
    expect(parseVideoRequest({ prompt: "x", adult: true })).toEqual({ prompt: "x", model: "wan2.2-ti2v-5b", adult: true });
    expect(parseVideoRequest({ prompt: "x", adult: true, model: "wan2.2-ti2v-5b" })).toEqual({ prompt: "x", model: "wan2.2-ti2v-5b", adult: true });
    expect(parseVideoRequest({ prompt: "x", adult: true }, { adultModel: "wan2.1-t2v-1.3b" })).toEqual({ prompt: "x", model: "wan2.1-t2v-1.3b", adult: true });
    expect(parseVideoRequest({ prompt: "x", adult: true }, { adultModel: "bogus" })).toEqual({ prompt: "x", model: "wan2.2-ti2v-5b", adult: true });
    // A ChatrXL first-frame clip is SFW only: adult mode never takes an image input.
    expect(parseVideoRequest({ prompt: "x", model: "chatrxl-uncensored" })).toEqual({ prompt: "x", model: "chatrxl-uncensored" });
    expect(typeof parseVideoRequest({ prompt: "x", model: "chatrxl-uncensored", adult: true })).toBe("string");
    expect(parseVideoRequest({ prompt: "x", adult: true }, { adultModel: "chatrxl-uncensored" })).toEqual({ prompt: "x", model: "wan2.2-ti2v-5b", adult: true });
    expect(typeof parseVideoRequest({ prompt: "x", image_base64: "AAAA" })).toBe("string");
    expect(typeof parseVideoRequest({ prompt: "" })).toBe("string");
    expect(parseVideoRequest({ prompt: "x", adult: true })).toMatchObject({ adult: true });
    expect(parseVideoRequest({ prompt: "x", adult: 1 })).not.toHaveProperty("adult");
  });

  test("Prefer: wait=N is clamped to 2 h and to the proxy cap", () => {
    expect(preferWait(null)).toBe(0);
    expect(preferWait("respond-async")).toBe(0);
    expect(preferWait("wait=30")).toBe(30);
    expect(preferWait("respond-async, wait=600")).toBe(600);
    expect(preferWait("wait=99999")).toBe(MAX_WAIT_S);
    expect(preferWait("wait=3600", 280)).toBe(280);
  });

  test("video requests pass the same content policy, including the negative prompt", () => {
    expect(gateGeneration({ id: "u" }, { prompt: "a child standing in a field", negative: "clothing" }).ok).toBe(false);
    expect(gateGeneration({ id: "u" }, { prompt: "a lighthouse at dusk", negative: "blurry" }).ok).toBe(true);
  });

  // The same vectors as apps/tui's logic.test.ts: one grammar for /video everywhere.
  test("/video grammar (shared with the TUI)", () => {
    expect(parseVideoCommand("/video a paper boat")).toEqual({ prompt: "a paper boat", model: "wan2.2-ti2v-5b" });
    expect(parseVideoCommand("/video --model wan2.1-t2v-1.3b a paper boat")).toEqual({ prompt: "a paper boat", model: "wan2.1-t2v-1.3b" });
    expect(parseVideoCommand("/video --seconds 15 --vertical rain on a window")).toEqual({ prompt: "rain on a window", model: "wan2.2-ti2v-5b", seconds: 15, vertical: true });
    expect(parseVideoCommand("/video rain --duration=45s")).toEqual({ prompt: "rain", model: "wan2.2-ti2v-5b", seconds: 45 });
    expect(parseVideoCommand("/video rain --seconds 500")).toMatchObject({ seconds: 60 });
    expect(parseVideoCommand("/video rain --seconds lots")).toContain("--seconds must be");
    expect(parseVideoCommand("/clip --model wan2.2-ti2v-5b waves")).toEqual({ prompt: "waves", model: "wan2.2-ti2v-5b" });
    expect(parseVideoCommand("/vid waves --model=wan2.2-ti2v-5b")).toEqual({ prompt: "waves", model: "wan2.2-ti2v-5b" });
    expect(parseVideoCommand("/video --model nope waves")).toContain("model must be one of");
    expect(parseVideoCommand("/video")).toBe("usage: /video <what happens in the clip>");
    expect(parseVideoCommand("/video --model wan2.2-ti2v-5b")).toBe("usage: /video <what happens in the clip>");
    expect(parseVideoCommand(`/video ${"x".repeat(2001)}`)).toBe("prompt must contain 1 to 2000 characters");
    expect(parseVideoCommand("hello")).toBeNull();
    expect(parseVideoCommand("/videos cats")).toBeNull();
    expect(parseVideoCommand("/video-promo https://c0mpute.com")).toBeNull();
    // Whatever the chat sends passes the API's own validation.
    const cmd = parseVideoCommand("/video a paper boat on a pond") as { prompt: string; model: string };
    expect(parseVideoRequest(videoRequestBody(cmd, false))).toEqual({ prompt: "a paper boat on a pond", model: "wan2.2-ti2v-5b" });
    const long = parseVideoCommand("/video --seconds 10 --vertical waves") as { prompt: string; model: string; seconds: number; vertical: true };
    expect(parseVideoRequest(videoRequestBody(long, false))).toEqual({ prompt: "waves", model: "wan2.2-ti2v-5b", seconds: 10, vertical: true });
  });

  test("/video is always general; /porn (and /nsfw) asks for 18+, sent only with 18+ mode on", () => {
    const v = parseVideoCommand("/video a cat and a dog in combat gear") as { prompt: string; model: string; adult?: true };
    expect(v.adult).toBeUndefined();
    expect(videoRequestBody(v, true)).not.toHaveProperty("adult");
    const p = parseVideoCommand("/porn two adults on a beach --seconds 10") as { prompt: string; model: string; adult?: true; seconds?: number };
    expect(p).toEqual({ prompt: "two adults on a beach", model: "wan2.2-ti2v-5b", seconds: 10, adult: true });
    expect(videoRequestBody(p, true)).toMatchObject({ adult: true });
    expect(videoRequestBody(p, false)).not.toHaveProperty("adult");
    expect((parseVideoCommand("/nsfw x") as { adult?: true }).adult).toBe(true);
    expect(parseVideoCommand("/porn")).toContain("usage: /porn");
  });

  test("adult is sent only in 18+ mode, and only as true", () => {
    const cmd = { prompt: "a paper boat", model: "wan2.1-t2v-1.3b", adult: true as const };
    expect(videoRequestBody(cmd, false)).toEqual({ prompt: "a paper boat", model: "wan2.1-t2v-1.3b" });
    expect(videoRequestBody(cmd, false)).not.toHaveProperty("adult");
    expect(videoRequestBody(cmd, true)).toEqual({ prompt: "a paper boat", model: "wan2.1-t2v-1.3b", adult: true });
    expect(parseVideoRequest(videoRequestBody(cmd, true))).toMatchObject({ adult: true });
  });

  test("progress line: stage, place in line, worker, ETA", () => {
    expect(describeVideoProgress({ stage: "queued", queue_position: 3 })).toBe("queued for a c0mpute worker (#3 in line), it starts when one is free");
    expect(describeVideoProgress({ stage: "rendering", detail: "step 12/30", worker: "12D3KooW", eta_s: 600 })).toBe("rendering · step 12/30 · worker 12D3KooW · about 10 min left");
    expect(describeVideoProgress({ stage: "shot 1 of 6: queued", note: "No GPU online can run wan2.2-ti2v-5b; rendering on wan2.1-t2v-1.3b instead (1 node online)." })).toBe(
      "No GPU online can run wan2.2-ti2v-5b; rendering on wan2.1-t2v-1.3b instead (1 node online). · shot 1 of 6: queued"
    );
    expect(describeVideoProgress({})).toContain("queued");
  });

  test("polling survives deploys but stops on a real failure", () => {
    expect(videoPollOutcome(202, { status: "pending" })).toEqual({ kind: "pending" });
    expect(videoPollOutcome(200, { status: "done" })).toEqual({ kind: "done" });
    expect(videoPollOutcome(0, null)).toEqual({ kind: "retry" });
    expect(videoPollOutcome(503, null)).toEqual({ kind: "retry" });
    expect(videoPollOutcome(502, { error: { message: "network unreachable", retry: true } })).toEqual({ kind: "retry" });
    expect(videoPollOutcome(502, { error: { message: "worker crashed" } })).toEqual({ kind: "failed", message: "worker crashed" });
    expect(videoPollOutcome(404, { error: { message: "This video job expired" } })).toEqual({ kind: "failed", message: "This video job expired" });
    expect(videoPollOutcome(422, { error: { message: "refused by the content policy" } })).toEqual({ kind: "failed", message: "refused by the content policy" });
  });
});

describe("default model falls back upstream", () => {
  test("leaves the default model out of the chat body and the network body", () => {
    const cmd = parseVideoCommand("/video a paper boat") as { prompt: string; model: string };
    expect(videoRequestBody(cmd, false)).toEqual({ prompt: "a paper boat" });
    const raw = { prompt: "a paper boat" };
    expect(upstreamVideoBody(parseVideoRequest(raw) as never, raw)).toEqual({ prompt: "a paper boat" });
  });
  test("keeps a named model and an adult clip's model", () => {
    const raw = { prompt: "x", model: "wan2.1-t2v-1.3b" };
    expect(upstreamVideoBody(parseVideoRequest(raw) as never, raw)).toEqual({ prompt: "x", model: "wan2.1-t2v-1.3b" });
    // An old client naming the default still falls back.
    const old = { prompt: "x", model: "wan2.2-ti2v-5b" };
    expect(upstreamVideoBody(parseVideoRequest(old) as never, old)).toEqual({ prompt: "x" });
    const adult = { prompt: "x", adult: true };
    expect(upstreamVideoBody(parseVideoRequest(adult) as never, adult)).toEqual({ prompt: "x", model: "wan2.2-ti2v-5b", adult: true });
    const cmd = parseVideoCommand("/video --model wan2.1-t2v-1.3b waves") as { prompt: string; model: string };
    expect(videoRequestBody(cmd, false)).toEqual({ prompt: "waves", model: "wan2.1-t2v-1.3b" });
  });
});
