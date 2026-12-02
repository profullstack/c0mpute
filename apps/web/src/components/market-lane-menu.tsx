import Link from "next/link";
import { LANES } from "@/lib/market-lanes";

/** Every market lane, one line each; `current` is shown unlinked. */
export function LaneMenu({ current }: { current?: string }) {
  return (
    <nav className="space-y-2 text-sm" aria-label="Market lanes">
      <h2 className="font-semibold text-[var(--color-fg)]">[ the market ]</h2>
      <ul className="grid sm:grid-cols-2 gap-x-6 gap-y-1">
        {LANES.map((l) => (
          <li key={l.slug}>
            {l.slug === current ? (
              <span className="accent">{l.title}</span>
            ) : (
              <Link href={`/market/${l.slug}`}>{l.title}</Link>
            )}
            <span className="text-xs text-[var(--color-dim)]"> · {l.comingSoon ? "coming" : l.tagline}</span>
          </li>
        ))}
      </ul>
    </nav>
  );
}
