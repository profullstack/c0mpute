import Link from "next/link";
import { KIND_INFO, MAX_DAYS, PRICE_USD_PER_DAY } from "@/lib/rentals/service";

/** The acceptable-use line every rent page shows. */
export function Aup() {
  return (
    <p className="text-xs leading-6 text-[var(--color-dim)] max-w-3xl">
      Acceptable use: no crypto mining, no port or vulnerability scanning of hosts you do not own, no spam (outbound mail ports are blocked), nothing
      illegal. We kill abusive boxes without notice or refund. The box is yours alone, runs on our own hardware behind an egress guard (no private
      networks), and is deleted with everything on it when the rental ends.
    </p>
  );
}

/** How to rent from the terminal or an agent. */
export function OtherWays({ kind }: { kind?: "shell" | "desktop" | "w3bs" }) {
  const k = kind ?? "shell";
  const ssh = k === "shell" || k === "w3bs";
  return (
    <section className="text-sm leading-7 max-w-3xl space-y-2">
      <h2 className="font-bold">from the terminal, an agent or the API</h2>
      <pre className="text-xs overflow-x-auto p-3 border border-[var(--color-rule)]">{`c0mpute login                      # CoinPay sign-in
c0mpute rent ${k} --days 1${ssh ? (k === "w3bs" ? "          # uses ~/.ssh/id_ed25519.pub" : "         # uses ~/.ssh/id_ed25519.pub") : ""}
c0mpute rent list | extend <id> --days 2 | stop <id>`}</pre>
      <p>
        API: <code>POST /api/v1/rentals {`{kind: "${k}", days${ssh ? ', ssh_key' : ""}}`}</code>, then <code>GET /api/v1/rentals/&lt;id&gt;</code> until it is running.
        MCP (<code>https://c0mpute.com/api/mcp</code>): <code>rent_box</code>, <code>rental_status</code>, <code>extend_rental</code>, <code>stop_rental</code>.
      </p>
    </section>
  );
}

export function KindCard({ kind, price = PRICE_USD_PER_DAY, note }: { kind: "shell" | "desktop" | "mac" | "w3bs"; price?: number; note?: string }) {
  const k = KIND_INFO[kind];
  return (
    <li className="gallery-card subgrid-card squircle">
      <h2 className="font-bold text-base">
        <Link href={`/rent/${kind}`} className="!border-0 text-[var(--color-fg)] hover:text-[var(--color-accent)]">
          {k.title}
        </Link>
      </h2>
      <p className="text-sm leading-6">{k.blurb}</p>
      <p className="text-xs text-[var(--color-dim)]">{k.specs}</p>
      <p className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span>
          {kind === "desktop" ? (
            <>
              <strong className="accent">2 hours free a day</strong> · then from $0.20/hour
            </>
          ) : (
            <>
              <strong className="accent">${price}/day</strong> · {note ?? `1-${MAX_DAYS} days`}
            </>
          )}
        </span>
        <Link href={`/rent/${kind}`}>
          <span aria-hidden="true">→ </span>rent a {kind === "w3bs" ? "W3BS OS box" : kind}
        </Link>
      </p>
    </li>
  );
}
