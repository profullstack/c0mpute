import { describe, expect, test } from "bun:test";
import { asDesktop, b64urlEncode, bridgeHello, bridgeUrl, parseLink, shareLink, timeLeft, upsert } from "./desktop-link";

const d = {
  id: "rent_abc12345",
  w: "12D3KooWDpJ7As7BWAwRMfu1VU2WCqNjvq387JEYKDBj4kx6nXTN",
  a: "a".repeat(64),
  p: "pw123456",
  e: 2_000_000_000,
  r: "430x932",
};

describe("desktop links", () => {
  test("round trip through a share link", () => {
    const link = shareLink(d);
    expect(link.startsWith("https://c0mpute.com/desktop#d=")).toBe(true);
    expect(parseLink(link)).toEqual(d);
    expect(parseLink(link.split("#")[1])).toEqual(d);
  });

  test("reads the Rust CLI's payload (v field, base64url, no padding)", () => {
    const rust = b64urlEncode(JSON.stringify({ v: 1, ...d }));
    expect(rust).not.toContain("=");
    expect(parseLink(`https://c0mpute.com/desktop#d=${rust}`)).toEqual(d);
  });

  test("rejects junk and bad fields", () => {
    expect(parseLink("")).toBeNull();
    expect(parseLink("not a link")).toBeNull();
    expect(asDesktop({ ...d, a: "short" })).toBeNull();
    expect(asDesktop({ ...d, id: "gs-0123456789abcdef" })).toBeNull();
    expect(asDesktop({ ...d, v: 2 })).toBeNull();
    expect(asDesktop({ ...d, p: "x".repeat(65) })).toBeNull();
    expect(asDesktop({ ...d, u: "Not A User" })).toBeNull();
  });

  test("takes the 16-character passwords c0mpute.com issues, and a Mac's user", () => {
    // c0mpute.com rentals carry randomBytes(12).base64url: 16 characters.
    const real = { ...d, p: "Ab3_-xY9Zq0wErT7" };
    expect(parseLink(shareLink(real))).toEqual(real);
    const mac = { ...real, u: "c0" };
    expect(parseLink(shareLink(mac))).toEqual(mac);
    expect(parseLink(shareLink(real))).not.toHaveProperty("u");
  });

  test("bridge url and hello", () => {
    expect(bridgeUrl("https://gateway.c0mpute.com")).toBe("wss://gateway.c0mpute.com/desktop/v1/ws");
    expect(bridgeUrl("http://127.0.0.1:7777/x?y")).toBe("ws://127.0.0.1:7777/desktop/v1/ws");
    expect(JSON.parse(bridgeHello(d))).toEqual({ v: 1, w: d.w, id: d.id, token: d.a });
  });

  test("upsert keeps names, drops long-ended desktops", () => {
    const old = { ...d, id: "rent_zzzzzzzz", e: 100 };
    const list = upsert([{ ...d, name: "work" }, old], { ...d, p: "newpass1" }, 1_000_000);
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe("work");
    expect(list[0].p).toBe("newpass1");
  });

  test("time left", () => {
    expect(timeLeft(100, 200)).toBe("ended");
    expect(timeLeft(90_000 + 3600, 0)).toBe("1d 2h left");
    expect(timeLeft(600, 0)).toBe("10m left");
  });
});
