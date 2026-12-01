import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Sql } from "../chat/store";
import { BOOK_FORMATS, BOOKS, bookBySlug, bookFormats, bookHasFormat } from "./catalog";
import { bookCorsHeaders, bookCorsOrigins } from "./cors";
import { checkForm, HONEYPOT_FIELD, renderToken } from "./guard";
import { INVITE_CAPS, parseEmailList, planInvites, type InviteContext } from "./invites";
import { cleanSource, createBookStore, LINK_TTL_MS, RESEND_GAP_MS } from "./leads";
import { downloadMail, inviteMail, welcomeMail } from "./mail";

function memSql(db = new Database(":memory:")): Sql {
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      if (!(p as unknown[]).length) return void db.exec(q);
      db.query(q).run(...(p as never[]));
    },
  };
}

const ctx = (over: Partial<InviteContext> = {}): InviteContext => ({
  inviter: "jane@acme.com",
  suppressed: new Set(),
  invited: new Set(),
  leads: new Set(),
  sentTodayByInviter: 0,
  sentTodayToDomain: 0,
  sentTodayGlobal: 0,
  ...over,
});

describe("parseEmailList", () => {
  test("splits commas, spaces, newlines and Name <addr> forms, lowercases and dedupes", () => {
    expect(parseEmailList("Bob <Bob@Acme.com>, everyone@acme.com\nbob@acme.com; carol@acme.com nope")).toEqual(["bob@acme.com", "everyone@acme.com", "carol@acme.com"]);
    expect(parseEmailList(["a@acme.com", "mailto:b@acme.com."])).toEqual(["a@acme.com", "b@acme.com"]);
  });
});

describe("planInvites", () => {
  test("same domain only, never freemail, never yourself", () => {
    const p = planInvites(["bob@acme.com", "eve@evil.com", "jane@acme.com", "bad@@acme"], ctx());
    expect(p.send).toEqual(["bob@acme.com"]);
    expect(p.skipped.map((s) => s.reason)).toEqual(["other_domain", "yourself", "invalid"]);
    const free = planInvites(["bob@gmail.com"], ctx({ inviter: "jane@gmail.com" }));
    expect(free.send).toEqual([]);
    expect(free.skipped[0].reason).toBe("freemail");
  });

  test("respects suppression, earlier invites and readers who already have it", () => {
    const p = planInvites(["a@acme.com", "b@acme.com", "c@acme.com"], ctx({ suppressed: new Set(["a@acme.com"]), invited: new Set(["b@acme.com"]), leads: new Set(["c@acme.com"]) }));
    expect(p.send).toEqual([]);
    expect(p.skipped.map((s) => s.reason)).toEqual(["suppressed", "already_invited", "already_has_it"]);
  });

  test("caps per inviter, per domain and globally", () => {
    const list = Array.from({ length: 30 }, (_, i) => `u${i}@acme.com`);
    expect(planInvites(list, ctx()).send.length).toBe(INVITE_CAPS.perInviterPerDay);
    expect(planInvites(list, ctx({ sentTodayToDomain: INVITE_CAPS.perDomainPerDay - 2 })).send.length).toBe(2);
    const g = planInvites(list, ctx({ sentTodayGlobal: INVITE_CAPS.globalPerDay }));
    expect(g.send).toEqual([]);
    expect(g.skipped[0].reason).toBe("cap_global");
  });
});

describe("guard", () => {
  test("a fresh token is refused, an aged one passes, the honeypot always fails", () => {
    const t0 = 1_000_000_000_000;
    const tok = renderToken(t0, "k");
    expect(checkForm({ form_token: tok }, t0 + 100, "k")).toBe("bot");
    expect(checkForm({ form_token: tok }, t0 + 5_000, "k")).toBe("ok");
    expect(checkForm({ form_token: tok }, t0 + 7 * 3_600_000, "k")).toBe("stale");
    expect(checkForm({ form_token: tok, [HONEYPOT_FIELD]: "x" }, t0 + 5_000, "k")).toBe("bot");
    expect(checkForm({ form_token: tok.replace(/.$/, "A") }, t0 + 5_000, "k")).toBe("bot");
    expect(checkForm({}, t0, "k")).toBe("bot");
  });
});

describe("book store", () => {
  test("request, confirm by link, download, re-request throttle, unsubscribe", async () => {
    let now = Date.parse("2026-11-30T12:00:00Z");
    const s = createBookStore(memSql(), () => now);
    const r = await s.request({ email: "Jane@Acme.com", book: "b", source: "nodes", updates: false });
    expect(r.send && r.isNew).toBe(true);
    expect(r.token!.startsWith("c0b_")).toBe(true);

    const again = await s.request({ email: "jane@acme.com", book: "b", source: "status", updates: true });
    expect(again.send).toBe(false); // inside the resend gap: nothing mailed

    const lead = await s.openLink("b", r.token!);
    expect(lead?.email).toBe("jane@acme.com");
    expect(lead?.confirmed_at).toBeTruthy();
    expect(await s.openLink("other-book", r.token!)).toBeNull();
    expect(await s.download("b", r.token!)).not.toBeNull();

    const w = await s.claimWelcome("jane@acme.com", "b");
    expect(w?.startsWith("c0u_")).toBe(true);
    expect(await s.claimWelcome("jane@acme.com", "b")).toBeNull();

    now += RESEND_GAP_MS + 1;
    const fresh = await s.request({ email: "jane@acme.com", book: "b", source: "rent", updates: false });
    expect(fresh.send).toBe(true);
    expect(await s.openLink("b", r.token!)).toBeNull(); // replaced by the newer link
    expect(await s.openLink("b", fresh.token!)).not.toBeNull();

    const [l] = await s.leads("b");
    expect(l.first_source).toBe("nodes");
    expect(l.last_source).toBe("rent");
    expect(l.updates).toBe(true);
    expect(l.downloads).toBe(1);

    expect(await s.unsubscribe(fresh.unsubToken!)).toBe("jane@acme.com");
    expect((await s.leads("b"))[0].updates).toBe(false);

    now += LINK_TTL_MS + 1;
    expect(await s.openLink("b", fresh.token!)).toBeNull();
  });

  test("an invite is claimed once per address, ever, and can be suppressed", async () => {
    const s = createBookStore(memSql());
    const tok = await s.claimInvite("b", "jane@acme.com", "bob@acme.com");
    expect(tok?.startsWith("c0s_")).toBe(true);
    expect(await s.claimInvite("b", "carl@acme.com", "bob@acme.com")).toBeNull();
    await s.inviteResult("bob@acme.com", true);
    expect(await s.invitedCount("jane@acme.com")).toBe(1);
    const c = await s.inviteContext("jane@acme.com", ["bob@acme.com", "dan@acme.com"]);
    expect(c.invited.has("bob@acme.com")).toBe(true);
    expect(c.sentTodayByInviter).toBe(1);
    expect(c.sentTodayToDomain).toBe(1);
    expect(await s.suppress(tok!)).toBe("bob@acme.com");
    expect((await s.inviteContext("x@acme.com", ["bob@acme.com"])).suppressed.has("bob@acme.com")).toBe(true);
  });
});

describe("mail", () => {
  const book = BOOKS[0];
  test("the download email carries the link and a one-click unsubscribe", () => {
    const m = downloadMail({ to: "a@acme.com", book, site: "https://c0mpute.com", token: "c0b_x", unsubToken: "c0u_y" });
    expect(m.text).toContain("https://c0mpute.com/books/run-a-c0mpute-node/download?t=c0b_x");
    expect(m.headers?.["List-Unsubscribe"]).toBe("<https://c0mpute.com/api/v1/books/unsubscribe?t=c0u_y>");
  });
  test("an invite names the inviter and links the landing page and the suppression link", () => {
    const m = inviteMail({ to: "bob@acme.com", inviter: "jane@acme.com", book, site: "https://c0mpute.com", suppressToken: "c0s_z" });
    expect(m.subject).toContain("jane at acme.com");
    expect(m.text).toContain("https://c0mpute.com/books/run-a-c0mpute-node?ref=team");
    expect(m.text).toContain("/api/v1/books/suppress?t=c0s_z");
    expect(m.text).toContain("not on any list");
  });
  test("no em dashes in any copy", () => {
    const all = JSON.stringify([BOOKS, downloadMail({ to: "a@b.co", book, site: "s", token: "t", unsubToken: "u" }), inviteMail({ to: "a@b.co", inviter: "c@b.co", book, site: "s", suppressToken: "x" })]);
    expect(all).not.toContain("—");
  });
});

describe("gated files", () => {
  test("every format exists under content/books and none under public/", () => {
    for (const b of BOOKS) {
      for (const f of bookFormats(b)) {
        expect(existsSync(join(import.meta.dir, "../../../content/books", `${b.slug}.${f}`))).toBe(true);
        expect(existsSync(join(import.meta.dir, "../../../public/books", `${b.slug}.${f}`))).toBe(false);
      }
      expect(readFileSync(join(import.meta.dir, "../../../content/books", `${b.slug}.pdf`)).subarray(0, 4).toString()).toBe("%PDF");
    }
  });
});

describe("catalog", () => {
  test("each book offers its own formats", () => {
    const node = bookBySlug("run-a-c0mpute-node")!;
    const mosh = bookBySlug("moshscript")!;
    expect(bookFormats(node)).toEqual(["pdf", "epub", "html"]);
    expect(bookFormats(mosh)).toEqual(["pdf", "epub", "html", "md", "zip", "txt"]);
    expect(bookHasFormat(node, "md")).toBe(false);
    expect(bookHasFormat(mosh, "md")).toBe(true);
    expect(bookHasFormat(mosh, "exe")).toBe(false);
    for (const b of BOOKS) for (const f of bookFormats(b)) expect(BOOK_FORMATS[f]).toBeTruthy();
    expect(mosh.toc?.[0].chapters.length).toBe(14);
  });
});

describe("sources", () => {
  test("a brand site's page is recorded with its dots; junk is 'other'", () => {
    expect(cleanSource("moshscript.com/book")).toBe("moshscript.com/book");
    expect(cleanSource("book:moshscript")).toBe("book:moshscript");
    expect(cleanSource("<script>")).toBe("other");
  });
});

describe("cors", () => {
  const req = (origin?: string) => new Request("https://c0mpute.com/api/v1/books/form-token", { headers: origin ? { origin } : {} });
  test("brand sites are allowed, anyone else gets no CORS headers", () => {
    expect(bookCorsHeaders(req("https://moshscript.com"))["access-control-allow-origin"]).toBe("https://moshscript.com");
    expect(bookCorsHeaders(req("https://moshcoding.com"))["access-control-allow-origin"]).toBe("https://moshcoding.com");
    expect(bookCorsHeaders(req("https://evil.com"))).toEqual({});
    expect(bookCorsHeaders(req("http://moshscript.com"))).toEqual({});
    expect(bookCorsHeaders(req())).toEqual({});
    expect(bookCorsHeaders(req("https://moshscript.com"))["access-control-allow-credentials"]).toBeUndefined();
  });
  test("BOOK_CORS_ORIGINS adds origins; malformed entries are dropped", () => {
    const o = bookCorsOrigins({ BOOK_CORS_ORIGINS: "https://example.org, javascript:alert(1) http://plain.org" });
    expect(o).toContain("https://example.org");
    expect(o).toContain("https://moshscript.com");
    expect(o.some((x) => x.includes("plain.org") || x.includes("javascript"))).toBe(false);
  });
});

describe("brand-site book mail", () => {
  const book = bookBySlug("moshscript")!;
  test("download mail lists this book's formats and has a one-click unsubscribe", () => {
    const m = downloadMail({ to: "a@acme.com", book, site: "https://c0mpute.com", token: "c0b_x", unsubToken: "c0u_y" });
    expect(m.text).toContain("PDF, EPUB, HTML, Markdown, Markdown, per chapter or Plain text");
    expect(m.text).toContain("https://c0mpute.com/books/moshscript/download?t=c0b_x");
    expect(m.text).toContain("moshscript.com");
    expect(m.text).not.toContain("financial advice");
    expect(m.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
  });
  test("welcome mail uses the book's own start lines", async () => {
    const m = await welcomeMail({ to: "a@acme.com", book, site: "https://c0mpute.com", unsubToken: "c0u_y" });
    expect(m.text).toContain("npm i -g moshcode");
    expect(m.text).toContain("https://moshscript.com/book/sample");
    expect(m.text).not.toContain("/estimates");
    expect(m.headers?.["List-Unsubscribe"]).toBe("<https://c0mpute.com/api/v1/books/unsubscribe?t=c0u_y>");
  });
  test("an invite links the brand site's landing page", () => {
    const m = inviteMail({ to: "bob@acme.com", inviter: "jane@acme.com", book, site: "https://c0mpute.com", suppressToken: "c0s_z" });
    expect(m.text).toContain("https://moshscript.com/book?ref=team");
    expect(m.text).toContain("/api/v1/books/suppress?t=c0s_z");
  });
  test("no em dashes in the moshscript copy", async () => {
    const w = await welcomeMail({ to: "a@b.co", book, site: "s", unsubToken: null });
    expect(JSON.stringify([book, w, downloadMail({ to: "a@b.co", book, site: "s", token: "t", unsubToken: "u" })])).not.toContain("\u2014");
  });
});
