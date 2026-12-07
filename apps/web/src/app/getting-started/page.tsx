import { CodeBlock } from "@/components/CodeBlock";

export const metadata = {
  title: "getting-started — c0mpute",
  description: "Get up and running with c0mpute in minutes. Install the CLI, create your CoinPay DID, register as a worker, and submit your first GPU compute job.",
  alternates: { canonical: "https://c0mpute.com/getting-started" },
};

export default function GettingStartedPage() {
  return (
    <div className="max-w-3xl mx-auto px-6 py-16 space-y-10">
      <header className="space-y-2">
        <h1 className="text-2xl font-bold accent">getting-started</h1>
        <p className="comment">// install → identity → register → run → host → store privately → scrape</p>
      </header>

      <Section number="1" label="install the cli stack">
        <CodeBlock>{`$ curl -fsSL https://c0mpute.com/install.sh | sh`}</CodeBlock>
        <p className="text-sm text-[var(--color-dim)]">
          Installs three binaries into <code>~/.c0mpute/bin</code>:{" "}
          <span className="accent">c0mpute</span>,{" "}
          <span className="accent">coinpay</span>,{" "}
          <span className="accent">infernet</span>. No sudo. The worker
          self-upgrades every 60 seconds.
        </p>
        <p className="text-sm text-[var(--color-dim)]">
          Setting a machine up to earn? One command links it to your account and turns on everything it can do:{" "}
          <a href="/operator">become an operator</a>.
        </p>
      </Section>

      <Section number="2" label="sign in everywhere">
        <CodeBlock>{`$ c0mpute login`}</CodeBlock>
        <p className="text-sm text-[var(--color-dim)]">
          Signs in to coinpay (payments + your payable DID) and infernet (ties
          this node to your infernetprotocol.com account), one at a time.{" "}
          <code>c0mpute worker register</code> then sets up the DID
          automatically (uses your existing one or creates it).
        </p>
      </Section>

      <Section number="3" label="run a worker">
        <CodeBlock>{`$ c0mpute worker register
$ c0mpute worker start --gpu`}</CodeBlock>
      </Section>

      <Section number="4" label="submit a job">
        <CodeBlock>{`$ c0mpute transcode submit input.mov --preset hls --max-price 1.25
$ c0mpute infernet chat --model huihui_ai/qwen3.5-abliterated:4b "hello"
$ c0mpute crawl fetch https://example.com/ --max-price 0.01
$ c0mpute job status <job-id>`}</CodeBlock>
        <p className="text-sm text-[var(--color-dim)]">
          Scraping many pages at once? See{" "}
          <a className="accent" href="#distributed-scraper">step 10</a>.
        </p>
      </Section>

      <Section number="5" label="interactive tui">
        <CodeBlock>{`$ c0mpute tui`}</CodeBlock>
        <p className="text-sm text-[var(--color-dim)]">
          Live worker / job dashboard, terminal-native (react-blessed).
        </p>
      </Section>

      <Section number="6" label="upgrade & uninstall">
        <CodeBlock>{`$ c0mpute update              # check for + apply new release
$ c0mpute upgrade --check     # alias; just check, don't apply
$ c0mpute uninstall           # remove c0mpute
$ c0mpute uninstall --all     # remove c0mpute, coinpay, infernet
$ c0mpute uninstall --purge   # also remove ~/.config/c0mpute`}</CodeBlock>
      </Section>

      <Section number="7" label="check the stack">
        <CodeBlock>{`$ c0mpute doctor`}</CodeBlock>
        <p className="text-sm text-[var(--color-dim)]">
          Also lists every c0mpute worker, unit and identity on the machine. Run
          one worker per identity: starting a second one replaces the first, and{" "}
          <code>c0mpute doctor --fix</code> removes a leftover second unit (a
          system unit next to your user unit is the usual one). Copying{" "}
          <code>~/.config/c0mpute</code> to another machine copies the node&apos;s
          identity too; delete <code>identity.key</code> in the copy first.{" "}
          <a href="/docs#duplicate-workers">troubleshooting</a>
        </p>
      </Section>

      <Section number="8" label="host a site on c0mpute and point a Moshpit name at it">
        <p className="text-sm text-[var(--color-dim)]">
          Publish a directory of static files once. Hosting nodes keep three
          copies, replace any copy whose node disappears, and every c0mpute
          gateway serves it. Live example:{" "}
          <a className="accent" href="http://alt.2600/">alt.2600</a> is site{" "}
          <code>76eaa600f9373b7dd35b</code>, also at{" "}
          <a className="accent" href="https://gateway.c0mpute.com/s/76eaa600f9373b7dd35b/">
            gateway.c0mpute.com/s/76eaa600f9373b7dd35b/
          </a>{" "}
          and, for browsers without Moshpit DNS,{" "}
          <a className="accent" href="https://alt.2600.pit.world/">alt.2600.pit.world</a>.
        </p>

        <p className="text-sm">publish (after step 1):</p>
        <CodeBlock>{`$ c0mpute storage key init --backup-to ~/c0mpute-identity.backup   # once, on your first machine
$ c0mpute hosting publish ./public --name mysite
c0mpute identity password (signs your sites):
site:    76eaa600f9373b7dd35b
owner:   your account key (3f2a9c41d0e7…)
version: 1794403490504
copies:  3/3
url:     https://gateway.c0mpute.com/s/76eaa600f9373b7dd35b/

$ c0mpute hosting ls --mine   # your sites, with live copy counts`}</CodeBlock>
        <p className="text-sm text-[var(--color-dim)]">
          The site belongs to <span className="accent">you</span>, not to the
          machine you published from: it is signed with your account key,
          derived on your machine from your c0mpute identity (the same one{" "}
          <code>c0mpute dm</code> and <a className="accent" href="#private-storage">private storage</a>{" "}
          use). c0mpute.com and node operators never hold that key, so nobody
          but you can publish to or change your site. Any gateway serves it at{" "}
          <code>/s/&lt;site_id&gt;/</code>, for example{" "}
          <code>https://gateway.c0mpute.com/s/&lt;site_id&gt;/</code>, with
          byte ranges so video seeks. Limits: 64 GiB per free site, 4 TiB
          with <code>--disks auto</code>. Sites over 1 GiB are striped over the
          network in 64 MiB groups; run the same command again to resume an
          interrupted publish.
        </p>

        <p className="text-sm" id="redeploy">re-deploy (update the same site, same URL):</p>
        <CodeBlock>{`$ c0mpute hosting publish ./public --name mysite   # same --name = new version of the same site`}</CodeBlock>
        <p className="text-sm text-[var(--color-dim)]">
          That is the whole re-deploy: the site id, its{" "}
          <code>/s/&lt;site_id&gt;/</code> URL, its Moshpit name and its
          domains all stay put, and gateways serve the new version within a
          minute (they cache for 60 s). Unchanged files are not uploaded again.
          The folder remembers which site it is in{" "}
          <code>.c0mpute/site.json</code> (hidden, never published); commit it
          with your site so every checkout re-deploys to the same place.
          Scripts and CI unlock the identity with{" "}
          <code>C0MPUTE_DM_PASSWORD</code>.
        </p>

        <p className="text-sm">publish from another machine:</p>
        <CodeBlock>{`# copy your identity once (or restore the backup you saved)
$ scp ~/.config/c0mpute/chat.key laptop:.config/c0mpute/chat.key
laptop$ c0mpute hosting publish ./public --name mysite   # same site, same URL`}</CodeBlock>
        <p className="text-sm text-[var(--color-dim)]">
          Same identity, same <code>--name</code>, same site, from any machine.
          Without the identity a machine cannot sign for your site, and publish
          stops rather than quietly making a second site with a new URL: it
          names the site the folder belongs to, and if the name is already live
          under another key it asks first (<code>--new-site</code> to really
          make a separate one).
        </p>

        <p className="text-sm">sites published before 0.3.73 (owned by one machine):</p>
        <CodeBlock>{`old-machine$ c0mpute hosting publish ./public --name mysite --move
moved:   ea0e1f5afde44477e71d (this machine's key) is empty now; mysite lives at <new_site_id>
repoint: moshcode name c0mpute <your.name> <new_site_id>   and any TXT _c0mpute-hosting.<domain> "site=<new_site_id>"`}</CodeBlock>
        <p className="text-sm text-[var(--color-dim)]">
          Older sites were signed with the publishing machine&apos;s key and keep
          working as they are: publishing them again from that machine still
          updates them in place. Run <code>--move</code> once on that machine
          to hand the site to your account key. The site id changes that one
          time, so repoint its Moshpit name and domains; after that it
          re-deploys from anywhere.
        </p>

        <p className="text-sm">take it down:</p>
        <CodeBlock>{`$ c0mpute hosting rm --name mysite   # finds the key that owns the live site
$ moshcode name c0mpute alt.2600 off  # and stop pointing the name at it`}</CodeBlock>

        <p className="text-sm">point a Moshpit name at it (free to register):</p>
        <CodeBlock>{`$ moshcode name c0mpute alt.2600 76eaa600f9373b7dd35b
$ moshcode dns resolve alt.2600
alt.2600 → edge.c0mpute.com

$ moshcode name c0mpute alt.2600 off  # stop serving it from c0mpute`}</CodeBlock>
        <p className="text-sm text-[var(--color-dim)]">
          The registry now answers the name with the c0mpute edge
          (edge.c0mpute.com). The edge holds a Moshpit CA certificate for the
          name and fetches <code>/s/&lt;site_id&gt;/</code> from whichever
          gateway is healthy, so <code>https://alt.2600</code> works for anyone
          on Moshpit DNS (<code>moshcode dns enable</code> installs the root)
          and <code>http://alt.2600</code> works without the root. Pointing
          the name at a server again takes it off c0mpute.
        </p>

        <p className="text-sm">or a domain you own:</p>
        <CodeBlock>{`$ c0mpute hosting publish ./public --name mysite --domain blog.example.org
# DNS:
#   TXT  _c0mpute-hosting.blog.example.org  "site=<site_id>"
#   A/AAAA  blog.example.org  ->  one or more gateways (TLS in front of :7777)`}</CodeBlock>
        <p className="text-sm text-[var(--color-dim)]">
          A gateway serves the domain only when both agree: the signed site
          record lists it and its TXT names the site.
        </p>

        <p className="text-sm">pay hosting nodes to keep it (d1sks marketplace):</p>
        <CodeBlock>{`$ c0mpute hosting disks --country DE,FI     # what --disks auto would pick
$ c0mpute hosting publish ./public --name mysite --disks auto
$ c0mpute hosting publish ./public --name mysite --disks auto --max-price 0.01 --copies 3`}</CodeBlock>
        <p className="text-sm text-[var(--color-dim)]">
          Picks preferred hosts from{" "}
          <a className="accent" href="https://d1sks.pwa.pit.world/disks?hosting=1">d1sks</a>,
          cheapest first. Keep a node running on the publishing machine: it
          challenges the holders and settles, as a dry run until{" "}
          <code>[payments]</code> is enabled. Free copies stay free.
        </p>

        <p className="text-sm">run your own public gateway:</p>
        <CodeBlock>{`# ~/.config/c0mpute/config.toml  (gateway and hosting are default roles)
[gateway]
bind = "0.0.0.0:7777"
announce = "https://gw.example.org"   # TLS in front of :7777`}</CodeBlock>
        <p className="text-sm text-[var(--color-dim)]">
          An announced gateway is listed as <code>gateway</code> on{" "}
          <code>/api/nodes</code>, where the Moshpit edge and other clients find
          gateways to fetch sites from. More in{" "}
          <a className="accent" href="https://github.com/profullstack/c0mpute/blob/master/docs/hosting.md">
            docs/hosting.md
          </a>
          .
        </p>
      </Section>

      <Section number="9" label="private storage" id="private-storage">
        <p className="text-sm text-[var(--color-dim)]">
          Anything you store that is not deliberately public is encrypted on
          your machine first, with keys only you hold. Node operators store,
          replicate and serve ciphertext and never get a key. Public sites
          (step 8) stay plaintext; everything else is private by default.
        </p>
        <CodeBlock>{`$ c0mpute storage key init --backup-to /media/usb/c0mpute-identity.json
$ c0mpute storage put taxes-2026.pdf          # encrypted here, 3 network copies
c0p1:3f0c9a1e5b7d2c4a8e6f
$ c0mpute storage get c0p1:3f0c9a1e5b7d2c4a8e6f -o taxes-2026.pdf

$ c0mpute storage key show                    # your c0ps1... identity, safe to share
$ c0mpute storage share c0p1:3f0c... --with c0ps1.Zb3...
$ c0mpute storage revoke c0p1:3f0c... --from c0ps1.Zb3...
$ c0mpute storage link c0p1:3f0c...           # https://gateway.c0mpute.com/p/<id>/#k=...

$ c0mpute hosting publish ./photos --name family --private
$ c0mpute storage mount ~/Private             # encrypted FUSE volume (Linux)
$ c0mpute storage put press-kit.zip --public  # plaintext, on purpose`}</CodeBlock>
        <p className="text-sm text-[var(--color-dim)]">
          <span className="accent">Lost keys mean lost data.</span> First use
          makes you save an encrypted backup of your identity; nobody can
          recover it for you. A link&apos;s key sits after <code>#</code>,
          which browsers never send to the gateway: the page decrypts in your
          browser.
        </p>
        <p className="text-sm text-[var(--color-dim)]">
          What an operator can see: ciphertext, its size rounded up to a
          coarse bucket (at most about 12% over), and when it is written and
          read. What it cannot see: the content, file names, the exact size,
          or who it is shared with, and the object alone does not say who
          owns it. Full threat model in{" "}
          <a className="accent" href="https://github.com/profullstack/c0mpute/blob/master/docs/private-storage.md">
            docs/private-storage.md
          </a>
          .
        </p>
      </Section>

      <Section number="10" label="run a distributed scraper" id="distributed-scraper">
        <p className="text-sm text-[var(--color-dim)]">
          Every worker fetches public pages for buyers by default
          (<code>crawl.fetch</code>): a static <code>GET</code> from the
          worker&apos;s own connection, robots.txt honoured, public addresses
          only, 1 MiB and 30 s per page. Send one job per URL and each gets its
          own auction, so a list spreads over the network&apos;s workers and
          their IPs.
        </p>
        <p className="text-sm">start a local buyer bridge once:</p>
        <CodeBlock>{`$ export C0MPUTE_JOBS_TOKEN=$(openssl rand -hex 24)
$ c0mpute jobs serve --listen 127.0.0.1:8788 --max-price 0.01`}</CodeBlock>
        <p className="text-sm">one request per URL:</p>
        <CodeBlock>{`$ curl -s http://127.0.0.1:8788/v1/jobs \\
    -H "Authorization: Bearer $C0MPUTE_JOBS_TOKEN" \\
    -d '{"workload": "crawl.fetch",
         "spec": {"v": 1, "url": "https://example.com/", "timeout_ms": 20000},
         "max_price": 0.005}'
{"job_id":"…","worker":"12D3KooW…","price":0.0,"output_hash":"…",
 "result":{"v":1,"ok":true,"duration_ms":412,
           "output":{"url":"https://example.com/","status":200,"headers":{…},"body":"<!doctype html>…"}}}`}</CodeBlock>
        <p className="text-sm">fan a list out, 8 in flight:</p>
        <CodeBlock>{`$ grep -v '^#' urls.txt | xargs -P 8 -I{} curl -s http://127.0.0.1:8788/v1/jobs \\
    -H "Authorization: Bearer $C0MPUTE_JOBS_TOKEN" \\
    -d '{"workload":"crawl.fetch","spec":{"v":1,"url":"{}"}}' \\
  | jq -c '{url: .result.output.url, worker, status: .result.output.status}'
{"url":"https://example.com/","worker":"12D3KooWA…","status":200}
{"url":"https://example.org/","worker":"12D3KooWQ…","status":200}`}</CodeBlock>
        <p className="text-sm text-[var(--color-dim)]">
          A refused or failed fetch still returns 200 with{" "}
          <code>&quot;ok&quot;: false</code> and an <code>error</code>; 503{" "}
          <code>no_bids</code> means no worker bid under your price. The worker
          sees the URL and headers you send, so keep secrets out of them or pin
          trusted workers with <code>allow_peers</code>. A runnable scraper
          (Node, no dependencies) is in{" "}
          <a className="accent" href="https://github.com/profullstack/c0mpute/tree/master/examples/distributed-scraper">
            examples/distributed-scraper
          </a>
          ; full reference at <a className="accent" href="/docs#crawl">/docs#crawl</a>.
        </p>
      </Section>
    </div>
  );
}

function Section({
  number,
  label,
  id,
  children,
}: {
  number: string;
  label: string;
  id?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-3" id={id}>
      <h2 className="text-lg">
        <span className="accent">[{number}]</span>{" "}
        <span className="text-[var(--color-fg)]">{label}</span>
      </h2>
      <div className="space-y-2 pl-5">{children}</div>
    </section>
  );
}
