// c0mpute chat's client ID metadata document: what a sign-in server that will
// not register a hosted app (Mozart) fetches to learn who we are. The server
// accepts it only when the redirect is on the document's own host, so both
// must come from the same site URL.
import { describe, expect, test } from "bun:test";
import { CALLBACK_PATH, CLIENT_DOC_PATH, catalogFor, clientDocument } from "./plugins";
import { policyFor } from "./plugin-policy";
import { siteUrl } from "./server";

describe("client ID metadata document", () => {
  test("its client_id is its own URL and the redirect is our callback on the same host", () => {
    const doc = clientDocument();
    expect(doc.client_id).toBe(`${siteUrl()}${CLIENT_DOC_PATH}`);
    expect(doc.redirect_uris).toEqual([`${siteUrl()}${CALLBACK_PATH}`]);
    expect(new URL(doc.redirect_uris[0]).host).toBe(new URL(doc.client_id).host);
    expect(doc.token_endpoint_auth_method).toBe("none");
    expect(doc.client_name).toBe("c0mpute chat");
  });
});

describe("Mozart in the catalog", () => {
  test("listed, off by default, and gated as a credits plugin", () => {
    const m = catalogFor().find((e) => e.slug === "mozart");
    expect(m?.url).toBe("https://api.mozartai.com/mcp");
    expect(m?.default).toBeUndefined();
    const policy = policyFor(m!.url);
    expect(policy?.kind).toBe("credits");
    expect(policy?.readOnly.has("get_credit_balance")).toBe(true);
    expect(policy?.readOnly.has("create_song")).toBe(false);
    expect(policy?.readOnly.has("master_song")).toBe(false);
  });
});
