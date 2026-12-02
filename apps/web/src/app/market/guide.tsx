import Link from "next/link";
import { CodeBlock } from "@/components/CodeBlock";
import { BROWSER_PRICE_USD_PER_MINUTE, PRICE_USD_PER_DAY, W3BS_PRICE_USD_PER_DAY } from "@/lib/rentals/service";

// The plain-language part of /market (2026-11-30): how buying works, what you can
// buy, and how we resell on demand. Prices come from the constants the product
// pages use; links go to pages that exist.

const BUY: { what: string; price: string; how: string; href: string }[] = [
  { what: "AI chat and the OpenAI-compatible API", price: "per request; 10 free a day", how: "c0mpute chat", href: "/chat" },
  { what: "Rent-a-shell (SSH, your key)", price: `$${PRICE_USD_PER_DAY}/day`, how: "c0mpute rent shell", href: "/rent/shell" },
  { what: "Rent-a-desktop (Linux, in your browser)", price: `$${PRICE_USD_PER_DAY}/day`, how: "c0mpute rent desktop", href: "/rent/desktop" },
  { what: "Rent-a-W3BS-OS box (SSH into W3BS OS)", price: `$${W3BS_PRICE_USD_PER_DAY}/day`, how: "c0mpute rent w3bs", href: "/rent/w3bs" },
  { what: "Rent-a-mac (macOS VM, Apple silicon)", price: "2x our cost per day", how: "c0mpute rent mac", href: "/rent" },
  { what: "Remote browser", price: `$${BROWSER_PRICE_USD_PER_MINUTE}/minute`, how: "c0mpute.com/rent/browser", href: "/rent/browser" },
  { what: "GPU and CPU jobs (transcode, images, video, training)", price: "sealed-bid auction under your price cap", how: "c0mpute <job> submit --max-price", href: "#rent" },
  { what: "Apps, sites and storage (3 copies)", price: "per use", how: "c0mpute apps deploy · hosting publish · storage put", href: "/apps" },
  { what: "Database schemas (DBML): validate, review, convert, clean-room scaffold", price: "$0.001/call; 10 free a day", how: "c0mpute dbml review · scaffold", href: "/docs#dbml" },
];

/** How it works, what to buy, how we resell, every way in. */
export function MarketGuide() {
  return (
    <>
      <section className="space-y-3 text-sm leading-7">
        <h2 className="font-semibold text-[var(--color-fg)]">[ how it works ]</h2>
        <p>
          c0mpute is a peer-to-peer network of machines. Anything you would do on a server, a desktop or a shell, you can rent here by
          the request, the minute or the day. Machines on the network are run by people like you, by us, and by providers we resell.
        </p>
        <ol className="list-decimal pl-6 space-y-1">
          <li>
            <strong className="text-[var(--color-fg)]">Sign in with CoinPay</strong> (OAuth 2.1, in the browser or <code>c0mpute login</code> in a terminal).
          </li>
          <li>
            <strong className="text-[var(--color-fg)]">Top up your balance</strong> with any coin or PayPal through CoinPay. No subscription, nothing renews by itself.
          </li>
          <li>
            <strong className="text-[var(--color-fg)]">Pick what you need.</strong> A node on the network runs it, and you are charged when it is up: never for a box
            that did not start.
          </li>
        </ol>
        <CodeBlock>{`$ curl -fsSL https://c0mpute.com/install.sh | sh
$ c0mpute login
$ c0mpute rent shell --days 1 --ssh-key ~/.ssh/id_ed25519.pub`}</CodeBlock>
      </section>

      <section className="space-y-3 text-sm leading-7">
        <h2 className="font-semibold text-[var(--color-fg)]">[ buy ]</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="text-[var(--color-dim)]">
              <tr>
                <th className="py-2 pr-4">what</th>
                <th className="py-2 pr-4">price</th>
                <th className="py-2">from a terminal</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--color-rule)]">
              {BUY.map((b) => (
                <tr key={b.what}>
                  <td className="py-2 pr-4">
                    <Link href={b.href}>{b.what}</Link>
                  </td>
                  <td className="py-2 pr-4">{b.price}</td>
                  <td className="py-2">
                    <code>{b.how}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-3 text-sm leading-7">
        <h2 className="font-semibold text-[var(--color-fg)]">[ how we resell ]</h2>
        <p>
          When nobody on the network has what you asked for (a Mac, a bigger GPU), we act as a reseller:{" "}
          <strong className="text-[var(--color-fg)]">pay-as-you-go, on demand.</strong>
        </p>
        <ul className="list-disc pl-6 space-y-1">
          <li>Your payment clears first. Only then do we rent the capacity from an upstream provider, for your order alone.</li>
          <li>We never prepay or hold stock, so there is no inventory cost to pass on to you.</li>
          <li>The price is 2x what it costs us, shown before you confirm.</li>
          <li>If the upstream box does not start, you are not charged.</li>
        </ul>
        <p className="text-xs text-[var(--color-dim)]">
          Resold items say so on their page (&quot;2x cost&quot;). Everything else runs on network nodes at the listed price.
        </p>
      </section>

      <section className="space-y-3 text-sm leading-7">
        <h2 className="font-semibold text-[var(--color-fg)]">[ every way in ]</h2>
        <ul className="list-disc pl-6 space-y-1">
          <li>
            <strong className="text-[var(--color-fg)]">Phone or laptop:</strong> this site; add it to your home screen. Desktops open in the browser.
          </li>
          <li>
            <strong className="text-[var(--color-fg)]">CLI:</strong> <code>c0mpute</code> for Linux, macOS and Windows (WSL).
          </li>
          <li>
            <strong className="text-[var(--color-fg)]">AI agents (MCP):</strong> <code>https://c0mpute.com/api/mcp</code>; spending asks for your confirmation.
          </li>
          <li>
            <strong className="text-[var(--color-fg)]">API:</strong> <code>https://c0mpute.com/v1</code> (OpenAI-compatible) and <code>/api/v1/rentals</code>.{" "}
            <Link href="/docs">docs</Link>
          </li>
        </ul>
      </section>
    </>
  );
}
