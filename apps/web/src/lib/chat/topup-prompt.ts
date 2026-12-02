// The moment someone runs out of free chat (or balance) is the one moment they
// want more. The upstream message was written for API callers ("POST
// /api/v1/billing/topup"), so a person in the chat window got a dead end.
// This turns those failures into a plain offer with a real button.

export type TopUpPrompt = { kind: "free_limit" | "balance"; title: string; body: string; href: string; cta: string };

const FREE = /free (daily )?limit|free queries|free requests used|free (tier )?quer(y|ies).*(used|reached)/i;
const BALANCE = /insufficient[_ ]balance|balance cannot pay|top (it )?up|lacks credit|payment required|\b402\b/i;

/** A top-up offer for a chat failure, or null when the failure is something else. */
export function topUpPrompt(failure: string | null | undefined, opts: { signedIn?: boolean } = {}): TopUpPrompt | null {
  if (!failure) return null;
  const href = "/checkout?option=5&source=chat-limit";
  if (FREE.test(failure)) {
    return {
      kind: "free_limit",
      title: "You've used today's free messages",
      body: `Free chat resets at 00:00 UTC. Add credit to keep going now: from $5, any coin or PayPal through CoinPay, billed per message at network prices${opts.signedIn ? "" : " (sign in first; it takes a passkey or CoinPay)"}.`,
      href,
      cta: "Add $5 credit",
    };
  }
  if (BALANCE.test(failure)) {
    return {
      kind: "balance",
      title: "Your balance is empty",
      body: "Add credit to keep chatting: from $5, any coin or PayPal through CoinPay.",
      href,
      cta: "Add credit",
    };
  }
  return null;
}
