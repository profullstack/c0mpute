// Server wiring for cloud GPU rentals: SQLite Cloud, the Infernet house charge
// (kind rent.gpu), the balance, the house spend guard and the providers.
// No "server-only" import, so instrumentation.ts can load it.
//
// Env (c0mpute--prod vault): VAST_API_KEY, THUNDER_API_TOKEN, RUNPOD_API_KEY (both
// also need C0MPUTE_RESALE_OK to name them), AKASH_MNEMONIC
// (the house's own Akash wallet; a provider with no key lists but is not rentable), C0MPUTE_GPU_MARGIN (default 0.25),
// C0MPUTE_GPU_MAX_COST_PER_HOUR (default $2, the most the house pays per box
// hour), C0MPUTE_GPU_RENTALS=0 switches the ticker off.

import { houseSpend } from "../billing/house-spend-server";
import { balanceFor, cloudSql, env, json, siteUrl } from "../chat/server";
import { charge } from "../rentals/charge";
import { createAkash, type AkashNet } from "./akash";
import { createAkashNet } from "./akash-chain";
import { createGpuService, DEFAULT_MARGIN, DEFAULT_MAX_COST_PER_HOUR, GpuRentalError, type GpuService } from "./service";
import { createGpuRentalsStore } from "./store";
import { createRunpod } from "./runpod";
import { createThunder } from "./thunder";
import { createVast } from "./vast";

const numEnv = (name: string, d: number, lo: number, hi: number) => {
  const n = Number(env(name));
  return env(name) && Number.isFinite(n) && n >= lo && n <= hi ? n : d;
};

/** Providers that gave us written permission to resell: C0MPUTE_RESALE_OK="thunder,runpod". Never list one without it. */
const resaleOk = (id: string) =>
  env("C0MPUTE_RESALE_OK")
    .split(",")
    .some((x) => x.trim() === id);

let _akash: { mnemonic: string; net: AkashNet } | null = null;
const akashNet = (): AkashNet | null => {
  const mnemonic = env("AKASH_MNEMONIC").trim();
  if (!mnemonic) return null;
  if (_akash?.mnemonic !== mnemonic) _akash = { mnemonic, net: createAkashNet({ mnemonic }) };
  return _akash.net;
};

let _svc: GpuService | null = null;
export const gpuService = () =>
  (_svc ??= createGpuService({
    store: createGpuRentalsStore(cloudSql),
    providers: [createVast({ key: () => env("VAST_API_KEY") }), createThunder({ token: () => env("THUNDER_API_TOKEN"), resaleOk: () => resaleOk("thunder") }), createRunpod({ key: () => env("RUNPOD_API_KEY"), resaleOk: () => resaleOk("runpod") }), createAkash({ net: akashNet })],
    charge,
    balance: async (sub) => {
      const b = (await balanceFor(sub)) as { total_spendable_usd?: unknown; balance_usd?: unknown } | null;
      const n = Number(b?.total_spendable_usd ?? b?.balance_usd);
      return b && Number.isFinite(n) ? n : null;
    },
    house: houseSpend(),
    margin: () => numEnv("C0MPUTE_GPU_MARGIN", DEFAULT_MARGIN, 0, 5),
    maxCostPerHour: () => numEnv("C0MPUTE_GPU_MAX_COST_PER_HOUR", DEFAULT_MAX_COST_PER_HOUR, 0.01, 50),
    topUpUrl: `${siteUrl()}/checkout`,
  }));

export function gpuErrorResponse(e: unknown) {
  if (e instanceof GpuRentalError) return json({ error: { message: e.message, code: e.code, status: e.status, ...e.extra } }, e.status);
  console.error("gpu rentals:", e);
  return json({ error: { message: e instanceof Error ? e.message : String(e), code: "internal", status: 500 } }, 500);
}

let started = false;
/** Bill, renew and end cloud GPU rentals every minute (from instrumentation.ts). */
export function startGpuRentals(everyMs = 60_000) {
  if (started || env("C0MPUTE_GPU_RENTALS") === "0" || !(env("DATABASE_PATH") || env("SQLITE_CLOUD_URL"))) return;
  started = true;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await gpuService().tick();
    } catch (e) {
      console.error("gpu rentals: tick failed", e);
    } finally {
      running = false;
    }
  };
  const first = setTimeout(tick, 20_000);
  (first as { unref?: () => void }).unref?.();
  const t = setInterval(tick, everyMs);
  (t as { unref?: () => void }).unref?.();
}
