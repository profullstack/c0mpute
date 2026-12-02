// The Infernet house usage charge (POST /api/v1/billing/usage-charge, provider
// "house") shared by every rental kind. Its own module, free of "server-only"
// imports, so the GPU ticker can load it from instrumentation.ts.

import { infernet } from "../chat/server";
import type { Charger } from "./service";

export const charge: Charger = async (subject, body) => {
  try {
    const r = await infernet(
      "/api/v1/billing/usage-charge",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "house", ...body }), signal: AbortSignal.timeout(15_000) },
      { subject },
    );
    const data = ((await r.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    if (r.status >= 400) return { error: String(data.error ?? `billing answered ${r.status}`) };
