import { GpuPanel } from "./gpu-panel";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "rent-a-gpu: cloud GPUs by the hour over SSH — c0mpute",
  description:
    "Rent an RTX, A100 or H100 box by the hour from your c0mpute balance (CoinPay). SSH in with your own key, PyTorch, CUDA or Ollama ready. Nothing charged while it boots.",
  alternates: { canonical: "https://c0mpute.com/rent/gpu" },
};

export default async function RentGpuPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const { offer } = await searchParams;
  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-8">
      <header className="space-y-3">
        <h1 className="text-2xl font-bold accent">rent-a-gpu</h1>
        <p className="comment">// a whole cloud GPU box over SSH, your key, by the hour</p>
        <p className="text-sm leading-7">
          Pick a GPU, paste your SSH public key, and c0mpute rents the box for you on our own provider accounts (Vast.ai, Akash and Thunder Compute).
          You SSH in as root (ubuntu on Thunder) with PyTorch, CUDA or Ollama ready (no Ollama on Akash). Billed per hour from your c0mpute balance, which you top up with
          CoinPay; nothing is charged while it boots. Want inference without a box? Use the <a href="/market">c0mpute market</a> or the{" "}
          <a href="/docs">API</a>.
        </p>
      </header>
      <GpuPanel next="/rent/gpu" initialOffer={offer && /^[a-z0-9-]+:[\w.-]{1,80}$/.test(offer) ? offer : undefined} />
      <section className="text-sm leading-7 max-w-3xl space-y-2">
        <h2 className="font-bold">from the terminal, an agent or the API</h2>
        <pre className="text-xs overflow-x-auto p-3 border border-[var(--color-rule)]">{`curl https://c0mpute.com/api/v1/gpus/offers?gpu=RTX%204090
curl -X POST https://c0mpute.com/api/v1/gpus/rentals \\
  -H "authorization: Bearer $C0MPUTE_API_KEY" -H content-type:application/json \\
  -d '{"offer_id":"vast:123456","ssh_key":"ssh-ed25519 AAAA...","hours":4}'
curl -H "authorization: Bearer $C0MPUTE_API_KEY" https://c0mpute.com/api/v1/gpus/rentals/<id>
curl -X POST -H "authorization: Bearer $C0MPUTE_API_KEY" https://c0mpute.com/api/v1/gpus/rentals/<id>/stop`}</pre>
        <p>
          MCP (c0mpute.com/api/mcp): <code>gpu_offers</code>, <code>rent_gpu</code>, <code>gpu_rentals</code>, <code>gpu_rental_status</code>,{" "}
          <code>stop_gpu</code>.
        </p>
      </section>
      <p className="text-xs leading-6 text-[var(--color-dim)] max-w-3xl">
        Acceptable use: no crypto mining, no port or vulnerability scanning of hosts you do not own, no spam, nothing illegal. The box runs at the cloud
        provider under its own terms as well as ours; abusive boxes are deleted without notice or refund. It is yours alone and is deleted with
        everything on it when the rental ends, so copy out what you want to keep.
      </p>
    </div>
  );
}
