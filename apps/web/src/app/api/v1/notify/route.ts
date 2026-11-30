import { clientIp, json, rateLimit } from "@/lib/chat/server";
import { checkForm } from "@/lib/books/guard";
import { normEmail, validEmail } from "@/lib/books/invites";
import { isNotifyTopic } from "@/lib/books/leads";
import { bookStore } from "@/lib/books/server";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/notify {email, topic: "rent-mac", consent: true, source?, form_token, company_website}
 *
 * "Tell me when it is available": stored in the lead store (notify_leads) with
 * the page it came from, and nothing is emailed now. The answer is the same
 * whether the address was new or not, or the request looked like a bot.
 */
export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Send JSON: {email, topic, consent}" }, 400);
  }
  if (!isNotifyTopic(body.topic)) return json({ error: "topic: rent-mac" }, 400);
  const ok = json({ ok: true, message: "Thanks. We will email you once, when it is available." });
  const verdict = checkForm(body);
  if (verdict === "bot") return ok;
  if (verdict === "stale") return json({ error: "This page has been open a long time. Reload it and try again." }, 400);
  if (!rateLimit(`notify:${clientIp(req)}`, 12).ok) return json({ error: "Too many requests from here. Try again in an hour." }, 429);
  const email = typeof body.email === "string" ? normEmail(body.email) : "";
  if (!validEmail(email)) return json({ error: "Enter a valid email address." }, 400);
  if (body.consent !== true) return json({ error: "Tick the box so we can email you when it is available." }, 400);
  try {
    await bookStore().notifyMe({ email, topic: body.topic, source: String(body.source ?? body.topic) });
  } catch (e) {
    console.error("notify: failed", e);
    return json({ error: "Could not save that right now. Please try again." }, 502);
  }
  return ok;
}
