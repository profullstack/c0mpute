import { currentUser, json, unauthorized } from "@/lib/chat/server";
import { isGalleryAdmin } from "@/lib/gallery/server";
import { bookStore } from "@/lib/books/server";

export const dynamic = "force-dynamic";

const csvCell = (v: unknown) => {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/**
 * GET /api/v1/books/leads[?book=<slug>][&format=csv][&invites=1]: the lead list, for Profullstack admins only
 * (C0MPUTE_ADMIN_SUBS or an Infernet admin). `updates` marks readers who also asked for news;
 * only those may be mailed beyond the book itself, and never after `unsubscribed_at`.
 */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (!(await isGalleryAdmin(user))) return json({ error: "admins only" }, 403);
  const u = new URL(req.url);
  const store = bookStore();
  if (u.searchParams.get("invites") === "1") return json({ invites: await store.invites() });
  // ?notify=rent-mac: who asked to hear when a Mac is available (or ?notify=all).
  const notify = u.searchParams.get("notify");
  if (notify) {
    const rows = await store.notifyLeads(notify === "all" ? undefined : notify);
    return json({ total: rows.length, notify: rows });
  }
  const leads = await store.leads(u.searchParams.get("book") || undefined);
  if (u.searchParams.get("format") === "csv") {
    const cols = ["email", "book", "first_source", "last_source", "updates", "confirmed_at", "unsubscribed_at", "downloads", "created_at"] as const;
    const body = [cols.join(","), ...leads.map((l) => cols.map((c) => csvCell(l[c])).join(","))].join("\n");
    return new Response(body, { headers: { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store" } });
  }
  return json({
    total: leads.length,
    confirmed: leads.filter((l) => l.confirmed_at).length,
    updates: leads.filter((l) => l.updates && !l.unsubscribed_at).length,
    leads,
  });
}
