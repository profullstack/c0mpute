// Doofbox (DIP 0043): a compute box built from refurbished parts bought on
// eBay, Amazon (Renewed) or Newegg (refurbished), sold at 2x what the parts
// cost us, built, burned in and deployed as a c0mpute node linked to the
// buyer's account, so the box earns to them (95%: the network's 5% house fee
// is the only cut).
//
// Prices are reference prices: what a listing in that condition costs on the
// day in PRICES_AS_OF. The quote an order is placed on is stored with the
// order; when the parts cost more than PRICE_SLACK above it on the day we buy,
// we ask the buyer before buying (pay the difference at 2x, swap a part, or a
// full refund).

export const MARKUP = 2;
/** What the owner keeps of what the box earns on c0mpute (the house fee is 5%). */
export const OWNER_SHARE = 0.95;
/** Parts may cost this much more than the quote before we ask the buyer first. */
export const PRICE_SLACK = 0.1;
/** A 256 GB boot SSD (some bases ship without a drive), thermal paste, cables, power and NVMe adapters: part of cost, so marked up like the parts. */
export const BUILD_KIT_USD = 60;
/** Shipping the finished box to the buyer (continental US), passed through at cost. */
export const SHIP_TO_YOU_USD = 95;
/** Hosted boxes: electricity passed through at cost, out of what the box earns. */
export const POWER_USD_PER_KWH = 0.16;
export const MAX_ORDER_USD = 20_000;
export const PRICES_AS_OF = "2026-11-30";

export type Store = "ebay" | "amazon" | "newegg";
export const STORE_LABEL: Record<Store, string> = { ebay: "eBay (refurbished/used)", amazon: "Amazon Renewed", newegg: "Newegg refurbished" };

type Sourced = {
  id: string;
  name: string;
  /** What it costs us, refurbished, before shipping. */
  cost_usd: number;
  ship_usd: number;
  store: Store;
  /** A listing or a search that finds it. */
  url: string;
  note: string;
};

export type Base = Sourced & {
  kind: "base";
  cpu: string;
  ram_gb: number;
  ram_type: "rdimm" | "udimm";
  ram_slots: number;
  psu_w: number;
  /** "lowprofile": SFF, only low-profile cards. "full": full-length double-slot cards. */
  gpu_fit: "lowprofile" | "full";
  max_gpus: number;
  /** How many 2.5-3 slot cards (3090-class) fit. */
  max_wide: number;
  /** Watts the stock PSU can give GPUs (after the CPU and drives). */
  gpu_power_w: number;
  /** Can take a standard ATX PSU, so a bigger one can replace the stock one. */
  atx_psu: boolean;
  m2_slots: number;
  drive_bays: number;
  /** System draw without GPUs, idle and loaded. */
  idle_w: number;
  load_w: number;
};

export type Gpu = Sourced & {
  kind: "gpu";
  vram_gb: number;
  tdp_w: number;
  /** "wide": 2.5-3 slots (one per workstation). */
  slot: "lowprofile" | "full" | "wide";
  /** Rough relative LLM inference throughput, RTX 3060 12GB = 1. */
  perf: number;
};

export type Ram = Sourced & { kind: "ram"; gb: number; ram_type: "rdimm" | "udimm" };
export type Disk = Sourced & { kind: "storage"; tb: number; media: "nvme" | "hdd" };
export type Psu = Sourced & { kind: "psu"; watts: number };
export type Part = Base | Gpu | Ram | Disk | Psu;

// ── the catalog ────────────────────────────────────────────────────────────
// Reference prices for PRICES_AS_OF (median buy-it-now listing in that
// condition, not auction lows). Refresh them here; every quote recomputes.

const ebay = (q: string) => `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(q)}&LH_BIN=1`;
const amazon = (q: string) => `https://www.amazon.com/s?k=${encodeURIComponent(q)}&i=renewed-store`;
const newegg = (q: string) => `https://www.newegg.com/p/pl?d=${encodeURIComponent(q)}&N=4016`;

export const BASES: Base[] = [
  {
    kind: "base",
    id: "optiplex-7080-sff",
    name: "Dell OptiPlex 7080 SFF",
    cpu: "Core i7-10700 (8 cores)",
    ram_gb: 16,
    ram_type: "udimm",
    ram_slots: 4,
    psu_w: 260,
    gpu_fit: "lowprofile",
    max_gpus: 1,
    max_wide: 0,
    gpu_power_w: 75,
    atx_psu: false,
    m2_slots: 1,
    drive_bays: 1,
    idle_w: 20,
    load_w: 90,
    cost_usd: 300,
    ship_usd: 0,
    store: "ebay",
    url: ebay("Dell OptiPlex 7080 SFF i7-10700 16GB"),
    note: "Small and quiet. Low-profile cards only (slot power, 75 W, no PCIe power lead). Good for storage, CPU jobs and small models.",
  },
  {
    kind: "base",
    id: "hp-z440",
    name: "HP Z440 workstation",
    cpu: "Xeon E5-1650 v4 (6 cores)",
    ram_gb: 64,
    ram_type: "rdimm",
    ram_slots: 8,
    psu_w: 700,
    gpu_fit: "full",
    max_gpus: 1,
    max_wide: 0,
    gpu_power_w: 250,
    atx_psu: false,
    m2_slots: 0,
    drive_bays: 4,
    idle_w: 60,
    load_w: 160,
    cost_usd: 450,
    ship_usd: 0,
    store: "ebay",
    url: ebay("HP Z440 E5-1650 v4 64GB 700W"),
    note: "The 700 W model: one double-slot card up to about 250 W (two 6-pin leads, adapter in the build kit). NVMe goes on a PCIe adapter.",
  },
  {
    kind: "base",
    id: "thinkstation-p520",
    name: "Lenovo ThinkStation P520 (900 W)",
    cpu: "Xeon W-2135 (6 cores)",
    ram_gb: 32,
    ram_type: "rdimm",
    ram_slots: 8,
    psu_w: 900,
    gpu_fit: "full",
    max_gpus: 2,
    max_wide: 1,
    gpu_power_w: 550,
    atx_psu: false,
    m2_slots: 2,
    drive_bays: 4,
    idle_w: 55,
    load_w: 170,
    cost_usd: 430,
    ship_usd: 0,
    store: "ebay",
    url: ebay("Lenovo ThinkStation P520 W-2135 32GB 900W"),
    note: "The 900 W model: one 3090 or two blower cards, two onboard M.2 slots. The best value base.",
  },
  {
    kind: "base",
    id: "precision-t5820",
    name: "Dell Precision T5820 (950 W)",
    cpu: "Xeon W-2135 (6 cores)",
    ram_gb: 64,
    ram_type: "rdimm",
    ram_slots: 8,
    psu_w: 950,
    gpu_fit: "full",
    max_gpus: 2,
    max_wide: 1,
    gpu_power_w: 600,
    atx_psu: false,
    m2_slots: 0,
    drive_bays: 4,
    idle_w: 55,
    load_w: 170,
    cost_usd: 850,
    ship_usd: 0,
    store: "ebay",
    url: ebay("Dell Precision T5820 W-2135 64GB 950W"),
    note: "950 W with 8-pin leads: one 3090-class card or two blower cards. NVMe on a PCIe adapter.",
  },
  {
    kind: "base",
    id: "precision-t7820",
    name: "Dell Precision T7820 (dual Xeon)",
    cpu: "2x Xeon Gold 6126 (24 cores)",
    ram_gb: 64,
    ram_type: "rdimm",
    ram_slots: 12,
    psu_w: 950,
    gpu_fit: "full",
    max_gpus: 2,
    max_wide: 1,
    gpu_power_w: 600,
    atx_psu: false,
    m2_slots: 0,
    drive_bays: 4,
    idle_w: 110,
    load_w: 300,
    cost_usd: 980,
    ship_usd: 0,
    store: "newegg",
    url: newegg("Dell Precision T7820 Xeon Gold refurbished"),
    note: "Two CPUs, 24 cores, 12 memory slots: the CPU-heavy box. Two double-slot GPUs.",
  },
];

export const GPUS: Gpu[] = [
  { kind: "gpu", id: "rtx-3050-6gb-lp", name: "RTX 3050 6GB (low profile, new)", vram_gb: 6, tdp_w: 70, slot: "lowprofile", perf: 0.45, cost_usd: 200, ship_usd: 0, store: "newegg", url: newegg("RTX 3050 LP 6G"), note: "Used ones are rare, so this one is new. Slot-powered; small models and image jobs." },
  { kind: "gpu", id: "rtx-a2000-12gb", name: "RTX A2000 12GB (low profile)", vram_gb: 12, tdp_w: 70, slot: "lowprofile", perf: 0.75, cost_usd: 490, ship_usd: 20, store: "ebay", url: ebay("RTX A2000 12GB low profile"), note: "Slot-powered 12 GB: the best card for the SFF box." },
  { kind: "gpu", id: "rtx-3060-12gb", name: "RTX 3060 12GB", vram_gb: 12, tdp_w: 170, slot: "full", perf: 1, cost_usd: 330, ship_usd: 20, store: "ebay", url: ebay("RTX 3060 12GB"), note: "The cheapest 12 GB card fast enough for 7-14B models." },
  { kind: "gpu", id: "tesla-p40-24gb", name: "Tesla P40 24GB", vram_gb: 24, tdp_w: 250, slot: "full", perf: 0.7, cost_usd: 370, ship_usd: 20, store: "ebay", url: ebay("Tesla P40 24GB"), note: "The cheapest 24 GB. Slow (Pascal) and passively cooled: fan shroud and EPS power adapter in the build kit." },
  { kind: "gpu", id: "rtx-4060ti-16gb", name: "RTX 4060 Ti 16GB", vram_gb: 16, tdp_w: 165, slot: "full", perf: 1.15, cost_usd: 470, ship_usd: 20, store: "ebay", url: ebay("RTX 4060 Ti 16GB"), note: "16 GB at low power; narrow memory bus, so slower than its VRAM suggests." },
  { kind: "gpu", id: "rtx-a4000-16gb", name: "RTX A4000 16GB", vram_gb: 16, tdp_w: 140, slot: "full", perf: 1.3, cost_usd: 820, ship_usd: 20, store: "ebay", url: ebay("RTX A4000 16GB"), note: "Single-slot blower: two fit any workstation here." },
  { kind: "gpu", id: "rtx-3090-24gb", name: "RTX 3090 24GB", vram_gb: 24, tdp_w: 350, slot: "wide", perf: 2.3, cost_usd: 1700, ship_usd: 25, store: "ebay", url: ebay("RTX 3090 24GB"), note: "Fast 24 GB: 30B models, video, fine-tunes. 2.5-3 slots, so one per box. Prices are up about 30% since August." },
  { kind: "gpu", id: "rtx-a5000-24gb", name: "RTX A5000 24GB", vram_gb: 24, tdp_w: 230, slot: "full", perf: 2, cost_usd: 2200, ship_usd: 20, store: "ebay", url: ebay("RTX A5000 24GB"), note: "24 GB blower at 230 W: two fit in one box for 48 GB." },
  { kind: "gpu", id: "rtx-a6000-48gb", name: "RTX A6000 48GB", vram_gb: 48, tdp_w: 300, slot: "full", perf: 2.5, cost_usd: 4900, ship_usd: 25, store: "ebay", url: ebay("RTX A6000 48GB"), note: "48 GB on one card: 70B models quantized. Two for 96 GB." },
];

export const RAMS: Ram[] = [
  { kind: "ram", id: "ddr4-32gb-rdimm", name: "32 GB DDR4 ECC RDIMM", gb: 32, ram_type: "rdimm", cost_usd: 375, ship_usd: 0, store: "ebay", url: ebay("32GB DDR4 3200 ECC RDIMM"), note: "Server pulls. Memory prices have more than doubled this year: add only what you need." },
  { kind: "ram", id: "ddr4-64gb-kit", name: "64 GB DDR4 kit (2x32)", gb: 64, ram_type: "udimm", cost_usd: 380, ship_usd: 0, store: "newegg", url: newegg("64GB DDR4 3200 2x32GB"), note: "Desktop memory for the SFF box." },
];

export const DISKS: Disk[] = [
  { kind: "storage", id: "nvme-1tb", name: "1 TB NVMe SSD (new)", tb: 1, media: "nvme", cost_usd: 140, ship_usd: 0, store: "amazon", url: "https://www.amazon.com/s?k=1TB+NVMe+Gen4", note: "New: refurbished SSDs are rare and not worth the risk. Model cache and scratch." },
  { kind: "storage", id: "nvme-2tb", name: "2 TB NVMe SSD (new)", tb: 2, media: "nvme", cost_usd: 290, ship_usd: 0, store: "newegg", url: newegg("2TB NVMe Gen4"), note: "New. Room for many models." },
  { kind: "storage", id: "hdd-8tb", name: "8 TB enterprise HDD (recertified)", tb: 8, media: "hdd", cost_usd: 280, ship_usd: 0, store: "newegg", url: newegg("8TB HGST Ultrastar recertified"), note: "For c0mpute storage and hosting." },
  { kind: "storage", id: "hdd-16tb", name: "16 TB enterprise HDD (recertified)", tb: 16, media: "hdd", cost_usd: 450, ship_usd: 0, store: "amazon", url: amazon("16TB Ultrastar HC550 Exos X16"), note: "Most terabytes per dollar (about $28/TB)." },
];

export const PSUS: Psu[] = [
  { kind: "psu", id: "psu-1000w", name: "1000 W ATX PSU (80+ Gold, new)", watts: 1000, cost_usd: 120, ship_usd: 0, store: "amazon", url: "https://www.amazon.com/s?k=1000W+ATX+3.1+Gold", note: "Only for bases with a standard ATX supply." },
];

const ALL: Part[] = [...BASES, ...GPUS, ...RAMS, ...DISKS, ...PSUS];
export const partById = (id: string): Part | undefined => ALL.find((p) => p.id === id);

// ── configuring and quoting ────────────────────────────────────────────────

export type Delivery = "hosted" | "ship";
export type Config = {
  base: string;
  gpu?: string | null;
  gpu_qty?: number;
  ram?: string | null;
  ram_qty?: number;
  storage?: { id: string; qty: number }[];
  delivery?: Delivery;
};

export type QuoteLine = { id: string; kind: Part["kind"]; name: string; qty: number; unit_usd: number; ship_usd: number; store: Store; url: string };
export type Quote = {
  config: Required<Omit<Config, "gpu" | "ram">> & { gpu: string | null; ram: string | null };
  lines: QuoteLine[];
  /** Parts + inbound shipping + build kit: what it costs us. */
  cost_usd: number;
  /** cost x MARKUP. */
  box_usd: number;
  delivery_usd: number;
  total_usd: number;
  specs: { cpu: string; gpus: number; vram_gb: number; ram_gb: number; storage_tb: number; perf: number; load_w: number; idle_w: number };
  /** Hosted only: electricity at full load, a month, at cost (taken from earnings). */
  power_usd_month: number | null;
  owner_share: number;
  markup: number;
  prices_as_of: string;
  summary: string;
};

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const int = (v: unknown, d: number) => {
  const n = Number(v ?? d);
  return Number.isInteger(n) ? n : NaN;
};

/** Normalize a config from a form or an API body; throws ConfigError with a person-readable reason. */
export function readConfig(body: unknown): Config {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const storage = Array.isArray(b.storage)
    ? b.storage.map((x) => {
        const o = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
        return { id: String(o.id ?? ""), qty: int(o.qty, 1) };
      })
    : [];
  const delivery = b.delivery === "ship" ? "ship" : b.delivery === undefined || b.delivery === "hosted" ? "hosted" : null;
  if (!delivery) throw new ConfigError('delivery: "hosted" or "ship"');
  return {
    base: str(b.base) ?? "",
    gpu: str(b.gpu),
    gpu_qty: int(b.gpu_qty, str(b.gpu) ? 1 : 0),
    ram: str(b.ram),
    ram_qty: int(b.ram_qty, str(b.ram) ? 1 : 0),
    storage,
    delivery,
  };
}

/** Check a config against the catalog and price it. Throws ConfigError when it cannot be built. */
export function quote(c: Config): Quote {
  const base = partById(c.base);
  if (!base || base.kind !== "base") throw new ConfigError(`base: pick one of ${BASES.map((b) => b.id).join(", ")}`);
  const lines: QuoteLine[] = [];
  const add = (p: Part, qty: number) => lines.push({ id: p.id, kind: p.kind, name: p.name, qty, unit_usd: p.cost_usd, ship_usd: p.ship_usd * qty, store: p.store, url: p.url });
  add(base, 1);

  let gpus = 0;
  let vram = 0;
  let perf = 0;
  let gpuW = 0;
  let gpu: Gpu | null = null;
  if (c.gpu) {
    const g = partById(c.gpu);
    if (!g || g.kind !== "gpu") throw new ConfigError(`gpu: pick one of ${GPUS.map((x) => x.id).join(", ")}`);
    gpu = g;
    gpus = c.gpu_qty ?? 1;
    if (!Number.isInteger(gpus) || gpus < 1) throw new ConfigError("gpu_qty: 1 or more");
    if (gpus > base.max_gpus) throw new ConfigError(`${base.name} takes at most ${base.max_gpus} GPU${base.max_gpus === 1 ? "" : "s"}`);
    if (g.slot === "wide" && gpus > base.max_wide) throw new ConfigError(base.max_wide ? `${g.name} takes 2.5-3 slots: ${base.name} fits ${base.max_wide}` : `${g.name} takes 2.5-3 slots and does not fit ${base.name}`);
    if (g.slot !== "lowprofile" && base.gpu_fit === "lowprofile") throw new ConfigError(`${base.name} is small form factor: only low-profile cards fit (${GPUS.filter((x) => x.slot === "lowprofile").map((x) => x.name).join(", ")})`);
    vram = g.vram_gb * gpus;
    perf = g.perf * gpus;
    gpuW = g.tdp_w * gpus;
    add(g, gpus);
  }
  let psu: Psu | null = null;
  if (gpuW > base.gpu_power_w) {
    if (!base.atx_psu) throw new ConfigError(`${gpus}x ${gpu!.name} draw ${gpuW} W; ${base.name}'s power supply gives GPUs ${base.gpu_power_w} W. Pick fewer or lower-power cards, or a bigger base.`);
    psu = PSUS.filter((p) => p.watts - (base.psu_w - base.gpu_power_w) >= gpuW).sort((a, b) => a.cost_usd - b.cost_usd)[0] ?? null;
    if (!psu) throw new ConfigError(`${gpus}x ${gpu!.name} draw ${gpuW} W: more than any power supply we fit in ${base.name}`);
    add(psu, 1);
  }

  let ramGb = base.ram_gb;
  if (c.ram) {
    const r = partById(c.ram);
    if (!r || r.kind !== "ram") throw new ConfigError(`ram: pick one of ${RAMS.map((x) => x.id).join(", ")}`);
    if (r.ram_type !== base.ram_type) throw new ConfigError(`${base.name} takes ${base.ram_type === "rdimm" ? "ECC RDIMM" : "desktop (UDIMM)"} memory, not ${r.name}`);
    const q = c.ram_qty ?? 1;
    if (!Number.isInteger(q) || q < 1 || q > 8) throw new ConfigError("ram_qty: 1 to 8");
    ramGb += r.gb * q;
    add(r, q);
  }

  let tb = 0;
  let nvme = 0;
  let hdd = 0;
  for (const s of c.storage ?? []) {
    const d = partById(s.id);
    if (!d || d.kind !== "storage") throw new ConfigError(`storage: pick from ${DISKS.map((x) => x.id).join(", ")}`);
    if (!Number.isInteger(s.qty) || s.qty < 1 || s.qty > 8) throw new ConfigError("storage qty: 1 to 8");
    if (d.media === "nvme") nvme += s.qty;
    else hdd += s.qty;
    tb += d.tb * s.qty;
    add(d, s.qty);
  }
  // Workstations without M.2 slots take NVMe on a PCIe adapter (in the build kit): up to 2.
  const m2 = base.m2_slots || 2;
  if (nvme > m2) throw new ConfigError(`${base.name} fits ${m2} NVMe drive${m2 === 1 ? "" : "s"}`);
  if (hdd > base.drive_bays) throw new ConfigError(`${base.name} has ${base.drive_bays} drive bay${base.drive_bays === 1 ? "" : "s"}`);

  const parts = lines.reduce((n, l) => n + l.unit_usd * l.qty + l.ship_usd, 0);
  const cost = round2(parts + BUILD_KIT_USD);
  const box = round2(cost * MARKUP);
  const delivery = c.delivery ?? "hosted";
  const deliveryUsd = delivery === "ship" ? SHIP_TO_YOU_USD : 0;
  const total = round2(box + deliveryUsd);
  if (total > MAX_ORDER_USD) throw new ConfigError(`over $${MAX_ORDER_USD.toLocaleString("en-US")}: write to us for a quote on a bigger build`);
  const loadW = base.load_w + gpuW + hdd * 8;
  const idleW = base.idle_w + gpus * 20 + hdd * 5;
  const powerMonth = delivery === "hosted" ? round2((loadW / 1000) * 24 * 30 * POWER_USD_PER_KWH) : null;
  const specs = { cpu: base.cpu, gpus, vram_gb: vram, ram_gb: ramGb, storage_tb: tb, perf: round2(perf), load_w: loadW, idle_w: idleW };
  const summary = [base.name, gpus ? `${gpus}x ${gpu!.name}` : "no GPU", `${ramGb} GB RAM`, tb ? `${tb} TB storage` : null].filter(Boolean).join(", ");
  return {
    config: { base: base.id, gpu: gpu?.id ?? null, gpu_qty: gpus, ram: c.ram ?? null, ram_qty: c.ram ? (c.ram_qty ?? 1) : 0, storage: c.storage ?? [], delivery },
    lines,
    cost_usd: cost,
    box_usd: box,
    delivery_usd: deliveryUsd,
    total_usd: total,
    specs,
    power_usd_month: powerMonth,
    owner_share: OWNER_SHARE,
    markup: MARKUP,
    prices_as_of: PRICES_AS_OF,
    summary,
  };
}

/** What a build is for: decides which config wins at a budget. */
export type Goal = "inference" | "storage" | "balanced";
export const GOALS: Goal[] = ["inference", "storage", "balanced"];

function score(q: Quote, goal: Goal): number {
  const s = q.specs;
  // A small price penalty: money is only spent where it buys what the goal is about,
  // never on filler (drives in an inference box, GPUs in a storage box).
  const spend = q.total_usd * 0.05;
  if (goal === "inference") return s.perf * 1000 + s.vram_gb * 20 + Math.min(s.storage_tb, 1) * 30 - spend;
  if (goal === "storage") return s.storage_tb * 100 - spend;
  return s.perf * 400 + s.vram_gb * 10 + s.storage_tb * 15 - spend;
}

/** Every build the catalog can make (bounded: one GPU model per box, at most two storage lines). */
export function* allConfigs(delivery: Delivery = "hosted"): Generator<Config> {
  const storages: { id: string; qty: number }[][] = [[]];
  const nv = DISKS.filter((d) => d.media === "nvme");
  const hd = DISKS.filter((d) => d.media === "hdd");
  for (const n of nv) storages.push([{ id: n.id, qty: 1 }]);
  for (const h of hd) for (const q of [1, 2, 4]) storages.push([{ id: h.id, qty: q }]);
  for (const n of nv) for (const h of hd) for (const q of [1, 2, 4]) storages.push([{ id: n.id, qty: 1 }, { id: h.id, qty: q }]);
  for (const b of BASES) {
    const gpuOpts: (string | null)[] = [null, ...GPUS.map((g) => g.id)];
    for (const g of gpuOpts) {
      const qtys = g ? Array.from({ length: b.max_gpus }, (_, i) => i + 1) : [0];
      for (const gq of qtys) for (const st of storages) yield { base: b.id, gpu: g, gpu_qty: gq, storage: st, delivery };
    }
  }
}

/** The best build for a budget (total price, delivery included) and goal, plus a cheaper and a bigger alternative. */
export function bestForBudget(budgetUsd: number, goal: Goal = "inference", delivery: Delivery = "hosted"): { best: Quote | null; cheaper: Quote | null; bigger: Quote | null } {
  const ok: { q: Quote; s: number }[] = [];
  for (const c of allConfigs(delivery)) {
    try {
      const q = quote(c);
      ok.push({ q, s: score(q, goal) });
    } catch {}
  }
  const within = ok.filter((x) => x.q.total_usd <= budgetUsd).sort((a, b) => b.s - a.s || a.q.total_usd - b.q.total_usd);
  const best = within[0]?.q ?? null;
  const bestScore = within[0]?.s ?? -1;
  const cheaper = best ? (within.filter((x) => x.q.total_usd <= best.total_usd * 0.75 && x.s < bestScore).sort((a, b) => b.s - a.s)[0]?.q ?? null) : null;
  const bigger = ok.filter((x) => x.q.total_usd > budgetUsd && x.s > bestScore).sort((a, b) => a.q.total_usd - b.q.total_usd || b.s - a.s)[0]?.q ?? null;
  return { best, cheaper, bigger };
}

/** The catalog as the API and the page show it. */
export function catalog() {
  return {
    markup: MARKUP,
    owner_share: OWNER_SHARE,
    price_slack: PRICE_SLACK,
    build_kit_usd: BUILD_KIT_USD,
    ship_to_you_usd: SHIP_TO_YOU_USD,
    power_usd_per_kwh: POWER_USD_PER_KWH,
    max_order_usd: MAX_ORDER_USD,
    prices_as_of: PRICES_AS_OF,
    stores: STORE_LABEL,
    goals: GOALS,
    bases: BASES,
    gpus: GPUS,
    ram: RAMS,
    storage: DISKS,
    psus: PSUS,
  };
}
