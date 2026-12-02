import { describe, expect, test } from "bun:test";
import { topUpPrompt } from "./topup-prompt";

describe("chat top-up prompt", () => {
  test("Infernet's free-limit message becomes an offer with a real button", () => {
    const p = topUpPrompt(
      "free daily limit reached (10 queries a day). Top up a compute balance to keep going, or spend what your nodes earned: POST /api/v1/billing/topup, or /api/v1/billing/fund-from-earnings.",
    );
    expect(p?.kind).toBe("free_limit");
    expect(p?.href).toBe("/checkout?option=5&source=chat-limit");
    expect(p?.body).toContain("sign in first");
    expect(topUpPrompt("this app's free queries for today are used up.", { signedIn: true })?.body).not.toContain("sign in first");
  });

  test("an empty balance gets the plain offer", () => {
    expect(topUpPrompt("your c0mpute balance cannot pay for this; top it up")?.kind).toBe("balance");
    expect(topUpPrompt("insufficient_balance")?.kind).toBe("balance");
  });

  test("other failures are left alone", () => {
    expect(topUpPrompt("HTTP 500")).toBeNull();
    expect(topUpPrompt("Rate limit exceeded — try again later")).toBeNull();
    expect(topUpPrompt(null)).toBeNull();
  });
});
