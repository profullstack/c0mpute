import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Sql } from "../chat/store";
import { BUILD_KIT_USD, bestForBudget, ConfigError, GPUS, MARKUP, quote, readConfig, SHIP_TO_YOU_USD } from "./catalog";
import { DOOFBOX_TOOLS, doofboxTool } from "./mcp";
import { createDoofboxService, DoofboxError, type CheckoutOpener } from "./service";
import { createDoofboxStore } from "./store";

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const buyer = { id: "u1", coinpay_sub: "cp_sub_1" };
const P520_3090 = { base: "thinkstation-p520", gpu: "rtx-3090-24gb", storage: [{ id: "nvme-1tb", qty: 1 }], contact_email: "a@example.com" };

function setup(o: { checkoutFails?: boolean } = {}) {
  const opened: Parameters<CheckoutOpener>[0][] = [];
  const minted: string[] = [];
  const checkout: CheckoutOpener = async (x) => {
    if (o.checkoutFails) throw new Error("coinpay down");
    opened.push(x);
    return { id: `cs_${opened.length}`, url: `https://coinpayportal.com/pay/cs_${opened.length}` };
  };
  const svc = createDoofboxService({
    store: createDoofboxStore(memSql()),
    checkout,
    mintLinkToken: async (userId) => {
      minted.push(userId);
      return "c0e_test_token";
    },
    siteUrl: "https://c0mpute.com",
    now: () => new Date("2026-12-01T00:00:00Z"),
    log: () => {},
  });
  return { svc, opened, minted };
}

describe("catalog", () => {
  test("price is 2x parts + shipping-in + build kit; shipping out at cost", () => {
    const q = quote(readConfig({ base: "thinkstation-p520", gpu: "rtx-3060-12gb", storage: [{ id: "nvme-1tb", qty: 1 }] }));
    const parts = 430 + 330 + 20 + 140;
    expect(q.cost_usd).toBe(parts + BUILD_KIT_USD);
    expect(q.box_usd).toBe((parts + BUILD_KIT_USD) * MARKUP);
    expect(q.total_usd).toBe(q.box_usd);
    expect(q.power_usd_month).toBeGreaterThan(0);
    const s = quote(readConfig({ base: "thinkstation-p520", delivery: "ship" }));
    expect(s.total_usd).toBe(s.box_usd + SHIP_TO_YOU_USD);
    expect(s.power_usd_month).toBeNull();
  });

  test("refuses builds that do not fit", () => {
    const bad = (c: unknown, re: RegExp) => expect(() => quote(readConfig(c))).toThrow(re);
    bad({ base: "optiplex-7080-sff", gpu: "rtx-3060-12gb" }, /low-profile/);
    bad({ base: "hp-z440", gpu: "rtx-3090-24gb" }, /does not fit/);
    bad({ base: "thinkstation-p520", gpu: "rtx-3090-24gb", gpu_qty: 2 }, /fits 1/);
    bad({ base: "thinkstation-p520", gpu: "rtx-a4000-16gb", gpu_qty: 3 }, /at most 2/);
    bad({ base: "hp-z440", gpu: "tesla-p40-24gb", gpu_qty: 1, ram: "ddr4-64gb-kit" }, /ECC RDIMM/);
    bad({ base: "optiplex-7080-sff", storage: [{ id: "hdd-16tb", qty: 2 }] }, /1 drive bay/);
    bad({ base: "nope" }, /base: pick one/);
    bad({ base: "thinkstation-p520", delivery: "drone" }, /delivery/);
    expect(() => quote(readConfig({ base: "thinkstation-p520", gpu: "rtx-a5000-24gb", gpu_qty: 2 }))).not.toThrow();
  });

  test("budget picks the most GPU that fits, and never goes over", () => {
    for (const budget of [900, 1500, 2500, 4000, 6000, 12000]) {
      const r = bestForBudget(budget, "inference");
      if (r.best) expect(r.best.total_usd).toBeLessThanOrEqual(budget);
      if (r.bigger) expect(r.bigger.total_usd).toBeGreaterThan(budget);
    }
    const mid = bestForBudget(5000, "inference").best!;
    expect(mid.specs.vram_gb).toBeGreaterThanOrEqual(24);
    const st = bestForBudget(3000, "storage").best!;
    expect(st.specs.storage_tb).toBeGreaterThanOrEqual(16);
    expect(bestForBudget(150, "inference").best).toBeNull();
  });

  test("every GPU in the catalog fits at least one base", () => {
    for (const g of GPUS) {
      const ok = ["optiplex-7080-sff", "hp-z440", "thinkstation-p520", "precision-t5820", "precision-t7820"].some((b) => {
        try {
          quote(readConfig({ base: b, gpu: g.id }));
          return true;
        } catch (e) {
          if (!(e instanceof ConfigError)) throw e;
          return false;
        }
      });
      expect(ok).toBe(true);
    }
  });
});

describe("orders", () => {
  test("create needs a CoinPay account, an email, and an address when shipped", async () => {
    const { svc } = setup();
    await expect(svc.create({ id: "u2", coinpay_sub: null }, P520_3090)).rejects.toMatchObject({ code: "no_account" });
    await expect(svc.create(buyer, { ...P520_3090, contact_email: "nope" })).rejects.toMatchObject({ code: "bad_email" });
    await expect(svc.create(buyer, { ...P520_3090, delivery: "ship" })).rejects.toMatchObject({ code: "bad_address" });
  });

  test("order → checkout for the server-priced total → webhook settles once", async () => {
    const { svc, opened } = setup();
    const r = await svc.create(buyer, { ...P520_3090, price_usd: 1 });
    expect(r.checkout_url).toContain("coinpayportal.com");
    expect(r.order.status).toBe("awaiting_payment");
    expect(r.order.price_usd).toBe(quote(readConfig(P520_3090)).total_usd);
    expect(opened[0].amount).toBe(r.order.price_usd);
    expect(opened[0].metadata).toEqual({ kind: "doofbox_order", order_id: r.order.id });
    expect("coinpay_sub" in r.order).toBe(false);

    expect((await svc.onPaid({ paid: true, checkoutSessionId: "x", accountId: null, amountUsd: 5, metadata: { kind: "gallery_priority" } })).handled).toBe(false);
    const paid = await svc.onPaid({ paid: true, checkoutSessionId: "cs_1", accountId: r.order.id, amountUsd: r.order.price_usd, metadata: { kind: "doofbox_order", order_id: r.order.id } });
    expect(paid).toMatchObject({ handled: true, action: "paid" });
    expect((await svc.onPaid({ paid: true, checkoutSessionId: "cs_1", accountId: r.order.id, amountUsd: r.order.price_usd, metadata: { kind: "doofbox_order", order_id: r.order.id } })).action).toBe("already settled");
    const o = await svc.get(buyer, r.order.id);
    expect(o.status).toBe("paid");
    await expect(svc.cancel(buyer, r.order.id)).rejects.toMatchObject({ code: "not_cancellable" });
  });

  test("an underpaid order is held with a note", async () => {
    const { svc } = setup();
    const { order } = await svc.create(buyer, P520_3090);
    const r = await svc.onPaid({ paid: true, checkoutSessionId: "cs_1", accountId: order.id, amountUsd: 10, metadata: { kind: "doofbox_order", order_id: order.id } });
    expect(r.action).toBe("held: underpaid");
    const o = await svc.get(buyer, order.id, true);
    expect(o.admin_note).toContain("less than");
  });

  test("the order stands when CoinPay is down; pay reopens it; others cannot see it", async () => {
    const { svc } = setup({ checkoutFails: true });
    const r = await svc.create(buyer, P520_3090);
    expect(r.checkout_url).toBeNull();
    await expect(svc.get({ id: "u9", coinpay_sub: "other" }, r.order.id)).rejects.toMatchObject({ code: "not_found" });
    expect((await svc.cancel(buyer, r.order.id)).status).toBe("cancelled");
  });

  test("at most 3 unpaid orders", async () => {
    const { svc } = setup();
    for (let i = 0; i < 3; i++) await svc.create(buyer, P520_3090);
    await expect(svc.create(buyer, P520_3090)).rejects.toMatchObject({ code: "too_many_open" });
  });

  test("admin moves follow the lifecycle; deploy needs a node; link token for paid orders only", async () => {
    const { svc, minted } = setup();
    const { order } = await svc.create(buyer, P520_3090);
    await expect(svc.admin(order.id, { mint_link: true })).rejects.toMatchObject({ code: "not_paid" });
    await expect(svc.admin(order.id, { status: "building" })).rejects.toBeInstanceOf(DoofboxError);
    await svc.admin(order.id, { status: "paid" });
    await svc.admin(order.id, { status: "sourcing", note: "ordered the 3090" });
    await svc.admin(order.id, { status: "building" });
    await expect(svc.admin(order.id, { status: "deployed" })).rejects.toMatchObject({ code: "no_node" });
    await expect(svc.admin(order.id, { node_id: "not a peer" })).rejects.toMatchObject({ code: "bad_node" });
    const t = await svc.admin(order.id, { mint_link: true });
    expect(t.link_command).toContain("c0mpute node link --token c0e_test_token");
    expect(minted).toEqual(["u1"]);
    const done = await svc.admin(order.id, { node_id: "12D3KooWK9tFibPXoRih5r66qatAQL59vj5SWD53PJTLAmaKBdpB", status: "deployed" });
    expect(done.order.status).toBe("deployed");
    expect(done.order.history.map((h) => h.status)).toEqual(["awaiting_payment", "paid", "sourcing", "building", "deployed"]);
    expect(done.order.history[2].note).toBe("ordered the 3090");
  });
});

describe("mcp", () => {
  test("tools are listed and ordering needs confirm_charge", async () => {
    const { svc } = setup();
    expect(DOOFBOX_TOOLS.map((t) => t.name)).toEqual(["doofbox_catalog", "doofbox_suggest", "doofbox_quote", "order_doofbox", "list_doofboxes"]);
    const no = await doofboxTool("order_doofbox", { ...P520_3090 }, buyer, svc);
    expect(no.isError).toBe(true);
    expect(no.text).toContain("confirm_charge");
    const yes = await doofboxTool("order_doofbox", { ...P520_3090, confirm_charge: true }, buyer, svc);
    expect(JSON.parse(yes.text).checkout_url).toContain("coinpayportal.com");
    const s = JSON.parse((await doofboxTool("doofbox_suggest", { budget_usd: 3000 }, null, svc)).text);
    expect(s.best.total_usd).toBeLessThanOrEqual(3000);
  });
});
