import { feeLabel, keepLabel } from "@/lib/billing/house-fee";
import { BROWSER_BLOCK_MINUTES, BROWSER_MAX_MINUTES, BROWSER_PRICE_USD_PER_MINUTE, PRICE_USD_PER_DAY } from "@/lib/rentals/service";
import { RentPanel } from "../rent-panel";
import { Aup } from "../rent-info";

export const dynamic = "force-dynamic";

export const metadata = {
  title: `remote browser: a TronBrowser you watch, drive and script on c0mpute, $${BROWSER_PRICE_USD_PER_MINUTE}/minute`,
  description: `TronBrowser on a c0mpute node: watch and drive it from your phone or any browser, share a watch-only live view, or drive it from code over the Chrome DevTools Protocol (Puppeteer, Playwright, MCP). $${BROWSER_PRICE_USD_PER_MINUTE} a minute from your c0mpute balance.`,
  alternates: { canonical: "https://c0mpute.com/rent/browser" },
};

export default function RentBrowserPage() {
  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-8">
      <header className="space-y-3">
        <h1 className="text-2xl font-bold accent">remote browser</h1>
        <p className="comment">// distributed browsing: TronBrowser on the c0mpute network</p>
        <p className="text-sm leading-7">
          TronBrowser on a c0mpute node: the tronbrowser.dev build (3.23) with its new-tab page, extensions and pit.world search, on its Chromium engine. The page streams to you; the toolbar you see is the viewer's, not TronBrowser's own. Watch and drive it live from any device in the <a href="/browse">c0mpute browse</a> viewer (tabs, address bar, back and forward,
          touch and keyboard), hand someone a watch-only link, or drive it from code: <code>c0mpute rent cdp &lt;id&gt;</code> serves it as a local Chrome DevTools endpoint for Puppeteer or Playwright, and
          the MCP tools let an AI agent browse with it. Its DevTools port is never on the internet; you reach it over the c0mpute network. 1 vCPU, 2 GiB RAM, behind the same egress guard as every
          rental.
        </p>
        <p className="text-sm leading-7">
          <strong className="accent">${BROWSER_PRICE_USD_PER_MINUTE}/minute</strong> (${Math.round(BROWSER_PRICE_USD_PER_MINUTE * 60 * 100) / 100}/hour), billed in {BROWSER_BLOCK_MINUTES}-minute blocks while it runs, up to the
          cap you set (at most {BROWSER_MAX_MINUTES} minutes per session). Nothing is charged if it never starts.
        </p>
        <p className="text-xs leading-6 text-[var(--color-dim)]">
          Scallion egress (sending the session out through c0mpute&apos;s onion-style relay network) is not offered yet: Scallion cannot carry a client&apos;s traffic today, so a session that asks for it is
          refused rather than sent out direct. Sessions run on Profullstack&apos;s own nodes for now; when community nodes host them, operators keep {keepLabel()} (a {feeLabel()} house fee).
        </p>
      </header>
      <RentPanel kind="browser" price={PRICE_USD_PER_DAY} next="/rent/browser" />
      <section className="text-sm leading-7 space-y-2">
        <h2 className="font-bold">give it to your AI agent</h2>
        <p>Paste this into Claude Code, Codex, or any agent with a shell:</p>
        <pre className="text-xs whitespace-pre-wrap p-3 border border-[var(--color-rule)]">Set up a c0mpute remote browser for yourself by reading https://c0mpute.com/browser.md</pre>
        <p>
          It sees a page as a short list with refs (<code>@e3 button &quot;Check out&quot;</code>), acts on them, and is told what changed. You can watch on your phone and take over.
        </p>
        <pre className="text-xs overflow-x-auto p-3 border border-[var(--color-rule)]">{`c0mpute rent drive <id> "goto example.com" "snapshot -i"
c0mpute rent drive <id> "click @e3" "wait --load load" "snapshot -i"
tron agent c0mpute start --yes     # rent one and drive it as if it were local`}</pre>
      </section>
      <section className="text-sm leading-7 space-y-2">
        <h2 className="font-bold">from the terminal, code or an agent</h2>
        <pre className="text-xs overflow-x-auto p-3 border border-[var(--color-rule)]">{`c0mpute login                       # CoinPay sign-in
c0mpute rent browser --minutes 30   # prints the viewer link and a watch-only link
c0mpute rent cdp <id>               # local CDP endpoint on 127.0.0.1:9222
# puppeteer.connect({ browserURL: "http://127.0.0.1:9222" })
# chromium.connectOverCDP("http://127.0.0.1:9222")
c0mpute rent stop <id>`}</pre>
        <p>
          Plugins: sessions start with extensions from the <a className="accent" href="https://tronbrowser.dev/store/">TronBrowser store</a>. MarkSyncr and CoinPay Wallet are built in; pick
          others on <a className="accent" href="/browse#bw-plugins">c0mpute.com/browse</a> or with <code>{`PUT /api/v1/rentals/extensions {on: ["defpromo"], off: ["marksyncr"]}`}</code> (store slugs;{" "}
          <code>GET</code> lists the store and your choice), or once per session with <code>extensions</code> on the create call.
        </p>
        <p>
          API: <code>POST /api/v1/rentals {`{kind: "browser", minutes}`}</code>, then <code>POST /api/v1/rentals/&lt;id&gt;/browser {`{commands: ["goto example.com", "snapshot -i"]}`}</code>. MCP (<code>https://c0mpute.com/api/mcp</code>): <code>start_browser</code>, <code>browser_navigate</code>,{" "}
          <code>browser_snapshot</code>, <code>browser_run</code>, <code>browser_screenshot</code>, <code>browser_click</code>, <code>browser_type</code>, <code>browser_text</code>, <code>stop_rental</code>.
        </p>
      </section>
      <Aup />
    </div>
  );
}
