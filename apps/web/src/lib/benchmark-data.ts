// Data for /benchmark: c0mpute storage next to the big storage services.
//
// Two kinds of number live here and they are kept apart on purpose:
//   * MEASURED: c0mpute put/get timings we ran ourselves with the c0mpute CLI
//     against the live network (see BENCH_METHOD). Raw runs are kept so the
//     page can show medians and anyone can check the arithmetic.
//   * PUBLISHED: competitors' list prices and specs, read from their own
//     pages on PRICES_CHECKED. Every figure has a source link. We did not
//     benchmark any competitor's throughput.
//
// To update: re-run the benchmark (the script is described in BENCH_METHOD),
// paste the new runs into BENCH_RUNS, and re-read each provider's page.

const GIB = 2 ** 30;
const MIB = 2 ** 20;

/** What each node holding a copy is paid per GiB-month (settle.rs FLOOR_PER_GIB_MONTH). */
export const C0MPUTE_FLOOR_USD_PER_GIB_MONTH = 0.004;
/** Copies the network keeps of every private object. */
export const C0MPUTE_COPIES = 3;

/** c0mpute paid storage per decimal TB-month, all copies included. */
export const c0mputeUsdPerTbMonth = () => (1e12 / GIB) * C0MPUTE_FLOOR_USD_PER_GIB_MONTH * C0MPUTE_COPIES;

/** The date every competitor price and spec below was read. */
export const PRICES_CHECKED = "2026-12-07";

export type Provider = {
  name: string;
  /** The plan or storage class priced. */
  plan: string;
  /** USD per decimal TB per month at list price; null when it cannot be stated as one number. */
  usdPerTbMonth: number | null;
  /** How the per-TB figure was worked out, in words. */
  priceNote: string;
  egress: string;
  freeTier: string;
  maxFile: string;
  /** End-to-end encryption: only the customer holds the key. */
  e2e: "yes" | "no" | "opt-in" | "plan-dependent";
  e2eNote: string;
  redundancy: string;
  /** Open protocol or API, and whether storage is spread across independent operators. */
  openness: string;
  decentralized: boolean;
  sources: { label: string; href: string }[];
};

export const C0MPUTE: Provider = {
  name: "c0mpute",
  plan: "private storage (`c0mpute storage put`)",
  usdPerTbMonth: c0mputeUsdPerTbMonth(),
  priceNote: `$${C0MPUTE_FLOOR_USD_PER_GIB_MONTH} per GiB-month to each of ${C0MPUTE_COPIES} holders, paid sites only. Free copies kept by volunteer nodes during the beta.`,
  egress: "none charged",
  freeTier: "free during the beta (volunteer copies)",
  maxFile: "128 GiB per file",
  e2e: "yes",
  e2eNote: "encrypted on your machine by default (AES-256-GCM); nodes hold ciphertext and no key",
  redundancy: "3 full copies on separate nodes, rebuilt when a holder leaves; holders are challenged to prove they still hold the bytes",
  openness: "open source CLI and protocol, no single operator",
  decentralized: true,
  sources: [
    { label: "private storage docs", href: "https://github.com/profullstack/c0mpute/blob/master/docs/private-storage.md" },
    { label: "hosting limits", href: "https://github.com/profullstack/c0mpute/blob/master/docs/hosting.md#limits" },
    { label: "pricing", href: "https://c0mpute.com/pricing#storage" },
  ],
};

export const PROVIDERS: Provider[] = [
  {
    name: "AWS S3",
    plan: "S3 Standard, us-east-1, first 50 TB",
    usdPerTbMonth: 23,
    priceNote: "$0.023 per GB-month",
    egress: "$0.09/GB for the first 10 TB a month, after 100 GB free",
    freeTier: "up to $200 of credits for new AWS customers",
    maxFile: "50 TB (multipart upload)",
    e2e: "no",
    e2eNote: "server-side encryption with AWS-held or KMS keys by default; client-side encryption is yours to build",
    redundancy: "at least 3 Availability Zones; designed for 99.999999999% durability",
    openness: "S3 API is the de facto standard; one operator",
    decentralized: false,
    sources: [
      { label: "AWS price list API, AmazonS3 us-east-1 (published 2026-11-29)", href: "https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonS3/current/us-east-1/index.json" },
      { label: "AWS price list API, data transfer us-east-1", href: "https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSDataTransfer/current/us-east-1/index.json" },
      { label: "S3 pricing (100 GB free egress, free tier)", href: "https://aws.amazon.com/s3/pricing/" },
      { label: "S3 durability", href: "https://docs.aws.amazon.com/AmazonS3/latest/userguide/DataDurability.html" },
      { label: "S3 upload limits", href: "https://docs.aws.amazon.com/AmazonS3/latest/userguide/upload-objects.html" },
    ],
  },
  {
    name: "Cloudflare R2",
    plan: "R2 Standard",
    usdPerTbMonth: 15,
    priceNote: "$0.015 per GB-month",
    egress: "free",
    freeTier: "10 GB-month a month",
    maxFile: "not checked",
    e2e: "no",
    e2eNote: "encrypted at rest with Cloudflare-held keys",
    redundancy: "designed for 99.999999999% durability",
    openness: "S3-compatible API; one operator",
    decentralized: false,
    sources: [
      { label: "R2 pricing", href: "https://developers.cloudflare.com/r2/pricing/" },
      { label: "R2 durability", href: "https://developers.cloudflare.com/r2/reference/durability/" },
    ],
  },
  {
    name: "Backblaze B2",
    plan: "B2 Cloud Storage",
    usdPerTbMonth: 6.95,
    priceNote: "$6.95 per TB-month",
    egress: "free up to 3x your average stored data, then $0.01/GB",
    freeTier: "first 10 GB",
    maxFile: "not checked",
    e2e: "no",
    e2eNote: "server-side encryption; client-side is yours to build",
    redundancy: "Reed-Solomon 17+3 shards; 99.999999999% annual durability claimed",
    openness: "S3-compatible API; one operator",
    decentralized: false,
    sources: [
      { label: "B2 pricing", href: "https://www.backblaze.com/cloud-storage/pricing" },
      { label: "B2 durability", href: "https://www.backblaze.com/docs/cloud-storage-resiliency-durability-and-availability" },
    ],
  },
  {
    name: "Storj",
    plan: "Object Storage, Standard",
    usdPerTbMonth: 7,
    priceNote: "$7 per TB-month",
    egress: "$7/TB",
    freeTier: "30-day free trial",
    maxFile: "not checked",
    e2e: "opt-in",
    e2eNote: "end to end when you upload with Uplink, libuplink, rclone or a self-hosted gateway; not with the hosted S3 gateway",
    redundancy: "erasure coded across independent nodes; designed for 99.999999999% durability",
    openness: "open source, S3-compatible; storage on independent operators",
    decentralized: true,
    sources: [
      { label: "Storj pricing", href: "https://www.storj.io/pricing" },
      { label: "Storj end-to-end encryption", href: "https://storj.dev/learn/concepts/encryption-key/design-decision-end-to-end-encryption" },
    ],
  },
  {
    name: "MEGA",
    plan: "Pro I, 3 TB storage + 3 TB transfer, billed monthly",
    usdPerTbMonth: null,
    priceNote: "EUR 9.99 a month for 3 TB, about EUR 3.33 per TB if full",
    egress: "3 TB transfer a month included",
    freeTier: "yes, with limited transfer",
    maxFile: "not checked",
    e2e: "yes",
    e2eNote: "zero-knowledge: encrypted on your device",
    redundancy: "not published",
    openness: "public SDK; one operator",
    decentralized: false,
    sources: [
      { label: "MEGA pricing (figures from the plan list the page loads)", href: "https://mega.io/pricing" },
    ],
  },
  {
    name: "Dropbox",
    plan: "Plus, 2 TB, billed monthly",
    usdPerTbMonth: 5.995,
    priceNote: "$11.99 a month for 2 TB, if full",
    egress: "included (sync and sharing)",
    freeTier: "2 GB (Basic)",
    maxFile: "transfers up to 50 GB",
    e2e: "plan-dependent",
    e2eNote: "not on Plus; end-to-end encryption is listed for the Advanced team plan only",
    redundancy: "not published",
    openness: "proprietary API; one operator",
    decentralized: false,
    sources: [{ label: "Dropbox plans", href: "https://www.dropbox.com/plans?billing=monthly" }],
  },
  {
    name: "Google Drive",
    plan: "Google One, 2 TB",
    usdPerTbMonth: 4.995,
    priceNote: "$9.99 a month for 2 TB, if full",
    egress: "included",
    freeTier: "15 GB",
    maxFile: "not checked",
    e2e: "no",
    e2eNote: "client-side encryption exists only on some Workspace business editions, not personal accounts",
    redundancy: "not published",
    openness: "proprietary API; one operator",
    decentralized: false,
    sources: [
      { label: "Google One plans", href: "https://one.google.com/about/plans" },
      { label: "Workspace client-side encryption editions", href: "https://knowledge.workspace.google.com/admin/security/about-client-side-encryption" },
    ],
  },
  {
    name: "iCloud+",
    plan: "2 TB (US)",
    usdPerTbMonth: 4.995,
    priceNote: "$9.99 a month for 2 TB, if full (12 TB is $59.99)",
    egress: "included",
    freeTier: "not checked",
    maxFile: "not checked",
    e2e: "opt-in",
    e2eNote: "iCloud Drive is end to end only with Advanced Data Protection turned on; otherwise Apple holds the keys",
    redundancy: "not published",
    openness: "no general storage API; one operator",
    decentralized: false,
    sources: [
      { label: "iCloud+ US prices", href: "https://support.apple.com/en-us/108047" },
      { label: "iCloud data security overview", href: "https://support.apple.com/en-us/102651" },
    ],
  },
  {
    name: "Box",
    plan: "Personal Pro, 100 GB",
    usdPerTbMonth: null,
    priceNote: "100 GB plan; box.com did not show us a price on the check date (bot wall), so we leave it out",
    egress: "included",
    freeTier: "10 GB, 250 MB upload limit",
    maxFile: "5 GB on Personal Pro",
    e2e: "no",
    e2eNote: "Box holds the keys on personal plans",
    redundancy: "not published",
    openness: "proprietary API; one operator",
    decentralized: false,
    sources: [{ label: "Box individual pricing", href: "https://www.box.com/pricing/individual" }],
  },
];

// ---------------------------------------------------------------------------
// Measured c0mpute performance.

export const BENCH_METHOD = {
  date: "2026-12-07",
  version: "c0mpute 0.3.183",
  machine: "seed.vienna: a 16 vCPU, 31 GiB RAM KVM virtual server in Vienna, Austria, Ubuntu 26.04 (it also runs a c0mpute node)",
  uplink:
    "about 52 Mbit/s up (50 MB to speed.cloudflare.com) and 55 Mbit/s down (100 MB from proof.ovh.net), measured with curl while a benchmark upload was running, so the idle link is at least this fast",
  /** Sizes we started but could not report yet, with what we observed. Shown on the page as is. */
  pending: [
    "1 GiB: not in the table yet. Our first 1 GiB put took 50 minutes (3,005 seconds) to reach 3 copies of all 7 encrypted parts; encrypting and publishing was 44 seconds of that, the rest was waiting for holders. Reading it back failed: after 413 seconds the gateway timed out on one part, so the run does not count. We are repeating the measurement and will add 1 GiB when we have complete runs.",
  ] as string[],
  runsPerSize: 3,
  steps: [
    "Generate a file of random bytes with `head -c <size> /dev/urandom`, so nothing compresses or deduplicates.",
    "Time `c0mpute storage put <file>` (private, the default) from start until it prints the c0p1: reference, which it does only once 3 of 3 network copies exist. That is time to durable, encryption included.",
    "Time `c0mpute storage get <c0p1:ref> -o <file>` end to end through the default gateway, decryption included, and compare its SHA-256 with the original.",
    "Repeat 3 times per size, report the median, and delete every test object with `c0mpute storage rm <ref> --yes`.",
  ],
};

export type BenchRun = { putS: number; getS: number | null; ok: boolean };
export type BenchSize = { label: string; bytes: number; runs: BenchRun[]; note?: string };

/** Raw runs from the benchmark on BENCH_METHOD.date. */
export const BENCH_RUNS: BenchSize[] = [
  {
    label: "1 MiB",
    bytes: 2 ** 20,
    runs: [
      { putS: 39.1, getS: 4.79, ok: true },
      { putS: 51.08, getS: 1.89, ok: true },
      { putS: 76.61, getS: 3.31, ok: true },
    ],
  },
  {
    label: "100 MiB",
    bytes: 100 * 2 ** 20,
    runs: [
      { putS: 165.02, getS: 64.96, ok: true },
      { putS: 155.73, getS: 25.48, ok: true },
      { putS: 230.25, getS: 160.51, ok: true },
    ],
  },
];

export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** MiB per second for `bytes` moved in `seconds`. */
export const mibPerSec = (bytes: number, seconds: number) => bytes / MIB / seconds;

export type BenchSummary = {
  label: string;
  bytes: number;
  okRuns: number;
  totalRuns: number;
  putMedianS: number | null;
  getMedianS: number | null;
  putMiBs: number | null;
  getMiBs: number | null;
  note?: string;
};

/** Medians over the runs that completed and read back byte for byte. */
export function summarize(size: BenchSize): BenchSummary {
  const good = size.runs.filter((r) => r.ok);
  const put = median(good.map((r) => r.putS));
  const get = median(good.flatMap((r) => (r.getS == null ? [] : [r.getS])));
  return {
    label: size.label,
    bytes: size.bytes,
    okRuns: good.length,
    totalRuns: size.runs.length,
    putMedianS: put,
    getMedianS: get,
    putMiBs: put ? mibPerSec(size.bytes, put) : null,
    getMiBs: get ? mibPerSec(size.bytes, get) : null,
    note: size.note,
  };
}
