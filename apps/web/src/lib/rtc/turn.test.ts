import { describe, expect, test } from "bun:test";
import {
  accountTag,
  clampTtl,
  iceServersFor,
  MAX_TTL_SECS,
  mintTurnCredential,
  parseKey,
  parseRelayOffer,
  pickRelays,
  publicHex,
  relaySecret,
  verifyTurnCredential,
  type RelayOffer,
} from "./turn";

// The same vectors node/crates/c0mpute-core/src/rtc_relay.rs asserts: the node
// key is bytes 0..31, the site key bytes 32..63.
const NODE_SECRET = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const SITE_SECRET = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 32));
const NODE_PUB = "8f40c5adb68f25624ae5b214ea767a6ec94d829d3d7b5e1ad1ba6f3e2138285f";
const SITE_PUB = "358072d6365880d1aeea329adf9121383851ed21a28e3b75e965d0d2cd166254";
const DERIVED = "686497e6de449e88a22b0562fb943ce0bed340aa07291342dff617f2e94fb49f";

describe("relay secret", () => {
  test("the site derives the relay's secret from its public key alone", () => {
    expect(publicHex(NODE_SECRET)).toBe(NODE_PUB);
    expect(publicHex(SITE_SECRET)).toBe(SITE_PUB);
    expect(relaySecret(SITE_SECRET, NODE_PUB, 1)).toBe(DERIVED);
    expect(relaySecret(SITE_SECRET, NODE_PUB, 2)).not.toBe(DERIVED);
    expect(() => relaySecret(SITE_SECRET, "abcd", 1)).toThrow();
  });

  test("site keys parse from hex or base64url", () => {
    expect(parseKey(SITE_SECRET.toString("hex"))?.equals(SITE_SECRET)).toBe(true);
    expect(parseKey(SITE_SECRET.toString("base64url"))?.equals(SITE_SECRET)).toBe(true);
    expect(parseKey("nope")).toBeNull();
    expect(parseKey(undefined)).toBeNull();
  });
});

describe("TURN REST credentials", () => {
  test("mint matches coturn's scheme and the Rust side", () => {
    const c = mintTurnCredential(DERIVED, "acct_123", 1_800_000_000, 600);
    expect(c.username).toBe("1800000600:acct_123");
    expect(c.credential).toBe("4lrTo71GtJpCMmswjFyMdkbIz3g=");
    expect(c.expires_at).toBe(1_800_000_600);
    expect(accountTag(DERIVED, "acct_123")).toBe("74c895c16d5be9c8ea27547cecbf94d3");
  });

  test("verify checks the password and the expiry", () => {
    const c = mintTurnCredential(DERIVED, "acct_123", 1_800_000_000, 600);
    expect(verifyTurnCredential(DERIVED, c.username, c.credential, 1_800_000_000)).toBe("acct_123");
    expect(verifyTurnCredential(DERIVED, c.username, c.credential, 1_800_000_600)).toBeNull();
    expect(verifyTurnCredential(DERIVED, "1800000601:acct_123", c.credential, 1_800_000_000)).toBeNull();
    expect(verifyTurnCredential("0".repeat(64), c.username, c.credential, 1_800_000_000)).toBeNull();
    expect(verifyTurnCredential(DERIVED, "garbage", c.credential, 0)).toBeNull();
  });

  test("ttl and account are bounded", () => {
    expect(clampTtl(undefined)).toBe(600);
    expect(clampTtl("5")).toBe(60);
    expect(clampTtl(1e9)).toBe(MAX_TTL_SECS);
    expect(mintTurnCredential(DERIVED, "a", 0, 1e9).expires_at).toBe(MAX_TTL_SECS);
    expect(() => mintTurnCredential(DERIVED, "has:colon", 0, 600)).toThrow();
    expect(() => mintTurnCredential(DERIVED, "", 0, 600)).toThrow();
  });
});

const offer = (node: string, over: Partial<RelayOffer> = {}): RelayOffer => ({
  node,
  host: `${node}.example.com`,
  port: 3478,
  key: NODE_PUB,
  gen: 1,
  allocations: 0,
  max_allocations: 100,
  bps: 0,
  capacity_bps: 100_000_000,
  ...over,
});

describe("relay discovery", () => {
  test("offers are re-checked", () => {
    const ok = parseRelayOffer("abcd1234", { host: "Turn.Example.com", port: 3478, key: NODE_PUB.toUpperCase(), gen: 2, region: "EU", allocations: 3, max_allocations: 100, bps: 5, capacity_bps: 10, tls_port: 5349 });
    expect(ok).toEqual({ node: "abcd1234", host: "turn.example.com", port: 3478, tls_port: 5349, key: NODE_PUB, gen: 2, region: "eu", allocations: 3, max_allocations: 100, bps: 5, capacity_bps: 10 });
    expect(parseRelayOffer("x", { host: "turn.example.com", port: 0, key: NODE_PUB })).toBeNull();
    expect(parseRelayOffer("x", { host: "turn.example.com", port: 3478, key: "short" })).toBeNull();
    expect(parseRelayOffer("x", { host: "bad host!", port: 3478, key: NODE_PUB })).toBeNull();
    expect(parseRelayOffer("x", null)).toBeNull();
  });

  test("full relays are skipped, the caller's region and the least loaded come first", () => {
    const relays = [
      offer("busy", { allocations: 95 }),
      offer("saturated", { bps: 95_000_000 }),
      offer("us", { region: "us-east", allocations: 1 }),
      offer("eu-loaded", { region: "eu", allocations: 50 }),
      offer("eu-idle", { region: "eu", allocations: 10 }),
    ];
    expect(pickRelays(relays, { region: "EU" }).map((r) => r.node)).toEqual(["eu-idle", "eu-loaded"]);
    expect(pickRelays(relays).map((r) => r.node)).toEqual(["us", "eu-idle"]);
    expect(pickRelays(relays, { limit: 10 }).length).toBe(3);
    expect(pickRelays([offer("dead", { max_allocations: 0 })])).toEqual([]);
  });

  test("ice servers carry STUN, TURN over UDP and TCP, and TLS when offered", () => {
    const cred = mintTurnCredential(DERIVED, "acct_123", 1_800_000_000, 600);
    expect(iceServersFor(offer("r1"), cred)).toEqual([
      { urls: ["stun:r1.example.com:3478"] },
      { urls: ["turn:r1.example.com:3478?transport=udp", "turn:r1.example.com:3478?transport=tcp"], username: cred.username, credential: cred.credential },
    ]);
    const v6 = iceServersFor(offer("r2", { host: "2001:db8::1", tls_port: 5349 }), cred);
    expect(v6[0].urls).toEqual(["stun:[2001:db8::1]:3478"]);
    expect(v6[1].urls).toContain("turns:[2001:db8::1]:5349?transport=tcp");
  });
});
