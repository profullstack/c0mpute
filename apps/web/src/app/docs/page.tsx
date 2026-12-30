import Link from "next/link";
import { CodeBlock as Code } from "@/components/CodeBlock";
import { commandList } from "@/lib/chat/commands";

export const metadata = {
  title: "docs — c0mpute",
  description: "CLI reference and cookbook for c0mpute: install, identity, workers, transcode jobs, AI inference, remote builds and CI without GitHub Actions, reputation, plugins, WebMCP tools for AI agents, and health checks.",
  alternates: { canonical: "https://c0mpute.com/docs" },
};

export default function DocsPage() {
  return (
    <div className="max-w-3xl mx-auto px-6 py-16 space-y-12">
      <header className="space-y-2">
        <h1 className="text-2xl font-bold accent">docs</h1>
        <p className="comment">// the cli is the surface; here's the cookbook</p>
      </header>

      <Section h="install" title="[ install ]">
        <Code>
          {`curl -fsSL https://c0mpute.com/install.sh | sh`}
        </Code>
        <P>
          Drops three binaries into <code>~/.c0mpute/bin</code>:{" "}
          <code>c0mpute</code>, <code>coinpay</code>, <code>infernet</code>.
          Self-upgrades on its own schedule.
        </P>
        <P>
          Variants:
        </P>
        <Code>
{`# c0mpute only (no coinpay, no infernet)
curl -fsSL https://c0mpute.com/install.sh | sh -s -- --minimal

# Worker box: also installs Docker + FFmpeg readiness checks
curl -fsSL https://c0mpute.com/install.sh | sh -s -- --worker

# Reinstall over an existing install
curl -fsSL https://c0mpute.com/install.sh | sh -s -- --force`}
        </Code>
      </Section>

      <Section h="identity" title="[ identity & wallet ]">
        <P>
          Every actor on the network has a CoinPay DID. Sign in to coinpay;{" "}
          <code>c0mpute worker register</code> then sets up the DID
          automatically (uses your existing one or creates it).
        </P>
        <Code>
{`c0mpute coinpay login                       # sign in (links your payable DID)
c0mpute coinpay reputation did setup        # use existing DID or create one
c0mpute coinpay reputation did me           # show active DID + key fingerprint
c0mpute coinpay wallet status               # linked addresses + balances`}
        </Code>
      </Section>

      <Section h="sign-in" title="[ sign in with CoinPay ]">
        <P>
          One c0mpute account works everywhere: the site and the installed app, chat, your node dashboard and fleet, the CLI and TUI,
          the API and MCP. Sign in at <Link href="/signin">/signin</Link> with <b>CoinPay</b> (OAuth 2.1 with PKCE; your CoinPay DID becomes your
          identity and payouts go to your CoinPay wallet) or a <b>passkey</b>. Passwords exist but are deprecated and will be removed.
          Add or remove methods, connect CoinPay and make API keys on <Link href="/account">/account</Link>.
        </P>
        <Code>
{`c0mpute login        # device sign-in: approve the code in your browser (any sign-in method)
c0mpute whoami       # the account, CoinPay DID and linked nodes
c0mpute logout       # forget this machine's key (~/.c0mpute/chat.json, mode 0600)
c0mpute chat login   # the same thing, kept for scripts that use it`}
        </Code>
        <P>
          API and MCP take <code>Authorization: Bearer c0k_...</code> (a key from <code>c0mpute login</code> or the account page). MCP clients
          (Claude, ChatGPT) can instead connect to <code>https://c0mpute.com/api/mcp</code> and sign in through OAuth; tools include{" "}
          <code>whoami</code>, <code>list_my_nodes</code>, <code>my_earnings</code>, <code>fleet_list</code>, <code>fleet_plan</code>, <code>fleet_action</code>,{" "}
          <code>fleet_earnings</code>, <code>earnings_pnl</code>, <code>fleet_alerts_get</code>, <code>fleet_alerts_set</code> and <code>link_node</code>.
        </P>
        <Code>
{`curl -H "authorization: Bearer $C0MPUTE_API_KEY" https://c0mpute.com/api/v1/me?nodes=1
curl -H "authorization: Bearer $C0MPUTE_API_KEY" https://c0mpute.com/api/v1/account`}
        </Code>
        <P>
          Sign in with c0mpute: an app that only needs to know who signed in asks OAuth for scope <code>profile</code>. Its key reads{" "}
          <code>GET /api/v1/me</code> (id, DID, name; <code>balance</code> is null) and nothing else: it cannot spend or reach any other route.
        </P>
      </Section>

      <Section h="link-node" title="[ link your node ]">
        <P>
          Linking proves you control a node: the server sends a one-shot challenge, the node signs it with its identity key (the key behind
          its peer id), and the node is verified to your account. Its earnings show on your account and it accepts fleet commands. Payouts
          need CoinPay connected.
        </P>
        <Code>
{`c0mpute login && c0mpute node link          # on the node
c0mpute node link --tags home,gpu --label den-3060

# Many boxes, no browser: an enrollment token (shown once, stored hashed, revocable)
c0mpute fleet token create --name rack-a --expires 7d --tags rack-a
curl -fsSL https://c0mpute.com/install.sh | sh -s -- --enroll c0e_...   # new boxes
c0mpute node link --token c0e_...                                       # installed boxes`}
        </Code>
        <P>
          To set a machine up to earn in one go, use the operator installer in place of the plain one. It links the node, turns on
          everything the hardware supports (the standard jobs, storage, site hosting, desktop rentals, VM desktops where there is KVM,
          apps and exec), installs Docker and the guard that keeps rented boxes off your network, caps storage and hosting so they
          cannot fill the disk, and stops the machine going to sleep. In a terminal it lists what it found and asks first. Linux asks
          for your sudo password once; a Mac asks for none unless you add an SSH key. Details: <Link href="/operator">/operator</Link>.
        </P>
        <Code>
{`curl -fsSL https://c0mpute.com/operator.sh | bash -s -- --enroll c0e_...
#   --yes                         do not ask
#   --services ai,storage,hosting exactly these (also: rent, vm, apps, exec, radio)
#   --desktops xfce,kde,gnome     VM desktops to offer (needs /dev/kvm)
#   --rate 0.0833                 your price for a desktop per hour ($2 a day)
#   --hosting-gib 50              disk for hosting, and again for storage
#   --authorize-key "ssh-ed25519 ..."   add the key and turn the SSH server on
#   --allow-sleep                 leave suspend alone`}
        </Code>
      </Section>

      <Section h="rent-desktop" title="[ rent a desktop ]">
        <P>
          A Linux desktop in a browser tab, reached over the c0mpute network. 60 minutes free every day, then billed by the 5 minutes
          at the rate of the host that takes it. Name a desktop environment and you get a virtual machine of your own (Debian 13)
          with it, logged in as a normal user named after your account, with passwordless sudo. Left out, it is the standard Xfce
          desktop in a container, with no root. A VM is new every time: nothing is kept between sessions.
        </P>
        <Code>
{`c0mpute rent desktop                       # standard Xfce, no root
c0mpute rent desktop --desktop kde         # your own VM: kde, gnome or xfce, with sudo
c0mpute rent desktop --desktop gnome --minutes 240 --max-price 0.10
c0mpute rent list | show <id> | extend <id> | stop <id>

POST /api/v1/rentals {"kind": "desktop", "desktop": "kde", "minutes": 120}
# 409 no_host when no host has that desktop ready; the answer lists the ones on offer
# MCP: rent_box {kind: "desktop", desktop: "kde"}`}
        </Code>
        <P>
          Only hosts with virtualization offer VM desktops, so <Link href="/rent/desktop">/rent/desktop</Link> lists the ones that are
          ready right now.
        </P>
      </Section>

      <Section h="fleet" title="[ manage a fleet ]">
        <P>
          The same fleet from every surface: <Link href="/dashboard/nodes">/dashboard/nodes</Link> (and the installed app), the TUI, the CLI,
          the API (<code>GET /api/v1/fleet</code>, <code>POST /api/v1/fleet/actions</code>) and MCP. Actions take one node, a selection, a tag
          or <code>--all</code>. pause, resume, update and restart are queued and signed by c0mpute.com; the node fetches them on its next poll
          (about a minute), checks the signature against the key it pinned when it linked, and reports back. Everything lands in the audit log.
        </P>
        <Code>
{`c0mpute fleet ls [--tag rack-a] [--json]
c0mpute fleet show <node>
c0mpute fleet peers [--tag rack-a] [--offline]   # your nodes' peer ids, for --workers "$(c0mpute fleet peers)"
c0mpute fleet plan --tag rack-a [--json]
c0mpute fleet pause|resume|update|restart <node...> | --tag rack-a | --all
c0mpute fleet tag <node...> --set vast,home  c0mpute fleet untag <node...> --set home
c0mpute fleet rename <node> "den 3060"       c0mpute fleet unlink <node...>
c0mpute fleet earnings [--json]              c0mpute fleet audit
c0mpute fleet token create|ls|revoke`}
        </Code>
        <P>
          Before maintenance, select nodes and choose <b>preview maintenance</b> or press <code>v</code> in the Fleet tab.
          The preview shows which models would lose their last reported provider on your account and suggests batches that
          keep another provider available. It sends no commands. Verify recovery and rerun the preview between batches.
          Check capacity, jobs, hosting and storage separately.
        </P>
        <Code>
{`c0mpute fleet plan <node...> | --tag rack-a | --all
# POST /api/v1/fleet/plan {"tag":"rack-a"}
# MCP fleet_plan {"tag":"rack-a"}`}
        </Code>
        <P>
          Node settings are signed commands too. The node writes them to <code>fleet-settings.json</code> in its config dir (never to your
          config.toml), and reports its new state on the next poll, so the fleet view shows what each node really serves. Models and the
          house/uncensored switches take effect at once; hosting and storage restart the worker after its running jobs finish. A
          command-line <code>--no-storage</code> / <code>--no-hosting</code> on the node still wins. <code>default</code> hands a setting back to
          the node&apos;s own config.
        </P>
        <Code>
{`c0mpute fleet models <node...|--tag T|--all> --set qwen3:4b,llama3:8b   # serve only these (--clear: all)
c0mpute fleet house-models on|off|default <node...|--tag T|--all>
c0mpute fleet uncensored on|off|default <node...|--tag T|--all>
c0mpute fleet hosting on|off|default <node...|--tag T|--all>
c0mpute fleet storage on|off|default <node...|--tag T|--all>
# API: POST /api/v1/fleet/actions {"action":"hosting","tag":"rack-a","args":{"on":false}}
#      {"action":"models","nodes":["AbCd1234"],"args":{"models":["qwen3:4b"]}}`}
        </Code>
      </Section>

      <Section h="alerts" title="[ fleet alerts ]">
        <P>
          Email when a node goes offline (default after 15 minutes), the fleet&apos;s earnings drop (the last 24 hours against the trailing
          7-day daily average, default 50% down), an update fails, or a disk runs low (default under 10 GB or 5% free). One email when it
          starts and one when it is fixed; a node that flaps inside the cooldown (default 60 minutes) does not send more. The address is
          confirmed by a link first. Set it on <Link href="/account#alerts">your account</Link>, or:
        </P>
        <Code>
{`c0mpute fleet alerts set --email you@example.com --offline-minutes 15 --disk-min-gb 20 --off earnings
c0mpute fleet alerts get [--json]
c0mpute fleet alerts test
# API: GET|PUT /api/v1/fleet/alerts, POST {"test":true}   MCP: fleet_alerts_get, fleet_alerts_set`}
        </Code>
      </Section>

      <Section h="earnings" title="[ earnings: cost, revenue, profit or loss ]">
        <P>
          <Link href="/dashboard/earnings">/dashboard/earnings</Link> (also <code>/earnings</code>) shows, for the signed-in account, what its nodes cost,
          what other buyers paid them, and the profit or loss that leaves, plus what the account itself spent. The same document comes from{" "}
          <code>GET /api/v1/earnings?window=24h|7d|30d|all</code> (session or <code>c0k_</code> key; default 30d) and the MCP tool{" "}
          <code>earnings_pnl</code>, which the browser extension shows.
        </P>
        <P>
          Revenue is only what another account was charged. A job bought by your own account, or by a c0mpute house account, is listed as own or
          house usage and is never revenue. A credited job with no proven buyer is unattributed, and so are settled credits whose payer Infernet does
          not report. The amount <code>c0mpute fleet earnings</code> prints is what the public job ledger credited at agreed prices, before the 5% fee;
          it includes all of the above, so it is not revenue. Only nodes linked with <code>c0mpute node link</code> are classified.
        </P>
        <P>
          Cost is what you enter per node: a monthly figure in USD (rent, power, hardware amortisation), an optional hourly rate on top, and a note.
          It is prorated over the whole window, busy or not. A node with no cost entered shows &quot;cost not set&quot; and is left out of profit and loss.
        </P>
        <Code>
{`# the document: operator (per node and totals, pnl, fee, payout, break_even), buyer (spend by service, balance), combined, notes
curl -sS https://c0mpute.com/api/v1/earnings?window=30d -H "authorization: Bearer $C0MPUTE_API_KEY"

# what each node costs (null clears a field; both null = cost not set)
curl -sS https://c0mpute.com/api/v1/earnings/costs -H "authorization: Bearer $C0MPUTE_API_KEY"
curl -sS -X PUT https://c0mpute.com/api/v1/earnings/costs -H "authorization: Bearer $C0MPUTE_API_KEY" \
  -d '{"nodes":[{"node":"ffig7P4J","monthly_usd":63,"hourly_usd":null,"note":"rented GPU"}]}'
# MCP: earnings_pnl {"window":"30d"}  (detail: true for the full document)`}
        </Code>
      </Section>

      <Section h="worker" title="[ run a worker ]">
        <P>
          Register, then start. <code>--gpu</code> opts into transcode +
          inference roles; storage / gateway roles run on any box.
        </P>
        <Code>
{`c0mpute worker register
c0mpute worker start \\
  --roles storage,transcode,gateway,verifier \\
  --storage 500GB \\
  --gpu

# Inspect status / restart / stop
c0mpute worker status
c0mpute worker stop`}
        </Code>
      </Section>

      <Section h="disk" title="[ disk: your share and attached volumes ]">
        <P>
          A node shares its whole disk with the network except 20 GiB, which it always keeps free. That covers storage shards,
          copies of hosted sites and seeded torrents together. To share less, set one number; the worker reads it when it starts.
        </P>
        <Code>
{`c0mpute disk                 # the share, where it comes from, what is held, the disk
c0mpute disk share 500GiB    # share at most 500 GiB (also 2TiB, 750G)
c0mpute disk share auto      # back to the default: everything but 20 GiB`}
        </Code>
        <P>
          <b>A large attached volume is used by itself</b> (c0mpute 0.3.196 and later). Servers often have a small system disk and a
          big data volume (<code>/mnt/vdb</code>, <code>/data</code>, a second NVMe). A node finds it and keeps what it stores there
          instead of under your home directory, with nothing to configure.
        </P>
        <ul className="text-sm leading-6 list-disc pl-5 space-y-1">
          <li>
            A volume counts when it is a real local filesystem (ext4, xfs, btrfs, zfs, apfs) of at least 100 GiB, on another
            device than the data dir, not removable, and not a system mount (<code>/</code>, <code>/boot</code>,{" "}
            <code>/home</code>, <code>/snap</code>, Docker&apos;s directories).
          </li>
          <li>
            A worker that holds nothing yet takes the volume with the most free space, when that is more than the data dir&apos;s
            own disk has. It makes <code>&lt;mount&gt;/c0mpute</code> and records the choice in{" "}
            <code>storage-volume.json</code> in the data dir. The choice stays put after that.
          </li>
          <li>
            Mount points usually belong to root. The <Link href="/operator">operator installer</Link> makes the directory for
            your user with its one sudo. By hand: <code>sudo install -d -o &quot;$USER&quot; -m 0750 /mnt/vdb/c0mpute</code>. A
            worker that cannot write there says so in its log and stays on the data dir.
          </li>
          <li>
            A node that already holds data is never moved by itself, and a directory that holds another node&apos;s data is never
            taken. <code>c0mpute disk volume</code> prints the exact commands to move.
          </li>
          <li>
            If the chosen volume is not mounted when the worker starts, the node stores on the data dir until it is back. It
            never writes into the empty mount point, which is the system disk.
          </li>
        </ul>
        <Code>
{`c0mpute disk volume               # volumes found, the root in use, what the next start does
c0mpute disk volume use /mnt/vdb  # store there (or \`auto\`: the roomiest one)
c0mpute disk volume use off       # stay on the data dir`}
        </Code>
        <P>
          A <code>[storage] root</code> you set to any other path in <code>config.toml</code> is used as written and turns this
          off, as do <code>[storage] auto_volume = false</code> and <code>C0MPUTE_VOLUMES=0</code>. App containers are not
          covered: their images and volumes live where Docker keeps its data (<code>data-root</code> in{" "}
          <code>/etc/docker/daemon.json</code>).
        </P>
      </Section>

      <Section h="shared-mounts" title="[ storage: one volume on several machines (experimental) ]">
        <P>
          <code>c0mpute storage mount</code> gives you an encrypted folder whose files live on the network. A plain mount assumes
          it is the only one. From c0mpute 0.3.209 a volume can be mounted on several machines at once: one writes, the others
          read and see each change about 5 seconds later. This is <b>off by default</b> and experimental.
        </P>
        <Code>
{`# the machine that writes (add --create the first time, for a new volume)
c0mpute storage mount ~/Private --volume backups --shared --create
c0mpute storage mount ~/Private --volume backups --shared

# any other machine
c0mpute storage mount ~/Private --volume backups --read-only`}
        </Code>
        <P>
          To make every read-write mount on a machine shared without the flag, set <code>shared_mounts = true</code> under{" "}
          <code>[storage]</code> in <code>~/.config/c0mpute/config.toml</code>, or <code>C0MPUTE_SHARED_MOUNTS=1</code> in the
          environment (<code>=0</code> turns it off again).
        </P>
        <P>
          A second <code>--shared</code> mount is refused and told which machine is writing. If that machine crashed, its turn
          runs out within a minute. A writer that lost its turn stops writing and keeps the files it could not store under{" "}
          <code>~/.local/share/c0mpute/volume-rescue/</code>. Not supported: two writers at once, file locks across machines,
          databases.
        </P>
        <P>
          <b>Known limit:</b> another machine only sees the volume once the network holds copies of it. Until{" "}
          <a href="https://github.com/profullstack/c0mpute/issues/919">issue 919</a> is fixed, rely on this only between mounts
          on one machine. Full details:{" "}
          <a href="https://github.com/profullstack/c0mpute/blob/master/docs/private-storage.md">docs/private-storage.md</a>.
        </P>
      </Section>

      <Section h="duplicate-workers" title="[ troubleshooting: one identity, two workers ]">
        <P>
          A node is its identity (<code>~/.config/c0mpute/identity.key</code>).
          Two processes running one identity bid under one peer id with
          different keys, and the one the buyer did not pick used to fail the
          job. Typical causes: a system unit (<code>/etc/systemd/system</code>,{" "}
          <code>User=you</code>) next to your user unit, or an identity dir
          copied to a second machine.
        </P>
        <P>What c0mpute does about it now:</P>
        <ul className="text-sm leading-6 list-disc pl-5 space-y-1">
          <li>
            Same machine: the newest <code>worker start</code> wins. The running
            worker stops bidding, finishes its jobs (up to 10 min) and exits with
            code 90; one that does not answer gets SIGTERM, then SIGKILL, after
            its pid, start time and binary are re-checked.
          </li>
          <li>
            Every unit c0mpute installs has{" "}
            <code>RestartPreventExitStatus=90 91</code>, so systemd does not
            restart the replaced worker. Older units get a drop-in from the
            running worker (your own user units; system units only as root,
            otherwise the log prints the <code>sudo</code> command). The new
            worker disables the replaced unit when it may.
          </li>
          <li>
            Two machines: buyers keep the newer process&apos;s bid and name its
            instance on the accept. The other one answers &quot;not mine&quot;, the
            buyer re-awards the job to the next bidder at once (no failed job,
            no bench), and the older twin stops bidding while the newer one runs.{" "}
            <Link href="/nodes">/nodes</Link> marks the node{" "}
            <em>duplicate identity</em>.
          </li>
        </ul>
        <Code>
{`c0mpute doctor          # every worker process, unit and identity lock here:
                        # duplicates, stale locks, wedged workers, old binaries
c0mpute doctor --fix    # disable the extra unit (prints sudo for system units)
c0mpute worker install  # one user unit; refuses if another unit runs a worker

# Remove a duplicate system unit by hand:
sudo systemctl disable --now c0mpute-worker.service

# A copied identity: give the copy its own identity before starting it
rm ~/.config/c0mpute/identity.key && c0mpute worker start`}
        </Code>
        <P>
          Exit codes: <code>90</code> replaced by a newer start,{" "}
          <code>91</code> a duplicate that stood down. Neither is a crash.
        </P>
      </Section>

      <Section h="networking" title="[ networking &amp; firewall ]">
        <P>
          To be dialable by other nodes — <strong>required</strong> for a
          bootstrap seed, recommended for a worker so it can receive jobs —
          open your libp2p p2p port. Pin it with{" "}
          <code>C0MPUTE_P2P_PORT=&lt;port&gt;</code> (otherwise a random port is
          used); <code>46337</code> is the convention. If your host has a{" "}
          <em>cloud</em> firewall (DigitalOcean, AWS SG, GCP), open the port
          there <strong>and</strong> in the host firewall — a cloud firewall
          drops traffic before ufw ever sees it.
        </P>
        <Code>
{`# host firewall (ufw)
sudo ufw allow 46337/tcp

# DigitalOcean cloud firewall (doctl)
doctl compute firewall add-rules <firewall-id> \\
  --inbound-rules "protocol:tcp,ports:46337,address:0.0.0.0/0,address:::/0"

# Railway: no host firewall — add a TCP Proxy (Settings -> Networking),
# or (per DIP-0010) run the seed on a droplet with a stable public IP.

# verify from OUTSIDE the box (not localhost):
#   https://check-host.net/check-tcp?host=<public-ip>:46337`}
        </Code>
      </Section>

      <Section h="transcode" title="[ submit a transcode job ]">
        <P>
          The transcode plugin handles FFmpeg workloads — H.264 / HEVC /
          AV1 with hardware acceleration where available. HLS uses the CPU H.264 encoder and packages the master playlist and segments into a ZIP. Local files and HLS require updated transcode workers. The original HEVC codec remains available as video-4k-hevc.
        </P>
        <Code>
{`# 1080p H.264 four-rendition HLS bundle
c0mpute transcode submit input.mov \\
  --preset hls \\
  --max-price 1.25 \\
  --output hls.zip

# AV1 4K transcode capped at $5
c0mpute transcode submit input.mp4 \\
  --preset video-4k \\
  --max-price 5.00 \\
  --output output.mp4

# List available presets
c0mpute transcode preset list`}
        </Code>
        <P>
          Job manifest schema (sent to workers, signed by your DID):
        </P>
        <Code>
{`{
  "version": "0.1",
  "network": "c0mpute",
  "type": "ffmpeg.transcode",
  "buyer": "did:coinpay:buyer:abc",
  "input": {
    "uri": "https://your-storage/input.mov",
    "sha256": "sha256:..."
  },
  "runtime": {
    "image": "ghcr.io/c0mpute/ffmpeg-runner@sha256:...",
    "command": ["transcode", "--preset", "hls"]
  },
  "output": {
    "format": "hls",
    "requirements": {
      "videoCodec": "h264",
      "audioCodec": "aac",
      "maxWidth": 1920,
      "maxHeight": 1080
    }
  },
  "payment": { "escrow": "coinpay", "maxPriceUsd": 1.25 },
  "validation": {
    "mode": "ffprobe",
    "checks": ["duration", "codec", "resolution", "bitrate"]
  }
}`}
        </Code>
      </Section>

      <Section h="infer" title="[ run AI inference ]">
        <P>
          The infernet plugin runs LLM and other ML inference on c0mpute
          workers' GPUs. Validation uses output-schema checks +
          spot-check duplicate execution.
        </P>
        <Code>
{`# Run a prompt on the network (stdin works too)
c0mpute infernet chat --model huihui_ai/qwen3.5-abliterated:4b "summarise this"
cat prompt.txt | c0mpute infernet chat --model huihui_ai/qwen3.5-abliterated:4b

# How many live nodes serve each model
c0mpute pool
c0mpute pool qwen

# The models one node advertises (node_id or row id)
c0mpute infernet model list --node <id>

# Models pulled on this machine
c0mpute infernet model list

# Hardware-aware model picks for writing, research, or coding
c0mpute infernet model recommend --use-case marketing
c0mpute infernet model recommend --use-case research
c0mpute infernet model recommend --use-case coding`}
        </Code>
      </Section>

      <Section h="api" title="[ chat API (OpenAI-compatible) ]">
        <P>
          Base URL <code>https://c0mpute.com/v1</code> with an API key
          (<code>c0k_...</code>) from the chat&apos;s keys tab:{" "}
          <code>POST /v1/chat/completions</code> and <code>GET /v1/models</code>.
          Any OpenAI SDK works. Honored: <code>model</code> (a model id, or{" "}
          <code>auto</code>, <code>auto:fast</code>, <code>auto:standard</code>,{" "}
          <code>auto:high</code>, <code>auto:max</code> for the router),{" "}
          <code>messages</code> (string content or text content parts; image
          parts get a 400, no vision model serves the API yet),{" "}
          <code>stream</code>, <code>temperature</code>,{" "}
          <code>max_tokens</code> (up to 8192), <code>response_format</code>{" "}
          (<code>json_object</code> / <code>json_schema</code>, as an
          instruction to the model) and the tool-calling fields below.
        </P>
        <P>
          <b>Live stats.</b> A streamed reply carries an SSE comment about once a
          second, <code>: stats {"{"}&quot;elapsed_ms&quot;, &quot;phase&quot;
          (queued | writing | done), &quot;eta_ms&quot;, &quot;ttft_ms&quot;,
          &quot;tokens_out&quot;, &quot;tokens_in&quot;, &quot;tokens_per_s&quot;,
          &quot;model&quot;, &quot;estimated&quot;{"}"}</code>, and a last one with{" "}
          <code>phase: &quot;done&quot;</code> just before{" "}
          <code>[DONE]</code>; OpenAI clients ignore comments. A JSON reply
          carries the same object as <code>x_c0mpute_stats</code>, and the MCP{" "}
          <code>chat</code> tool adds a one-line summary. Tokens are estimated
          at about 4 characters each (<code>estimated: true</code>) unless the
          node reports usage.
        </P>
        <P>
          <b>Tool calling.</b> <code>tools</code> (type <code>function</code>),{" "}
          <code>tool_choice</code> (<code>auto</code>, <code>none</code>,{" "}
          <code>required</code> or a named function),{" "}
          <code>parallel_tool_calls</code>, assistant messages with{" "}
          <code>tool_calls</code> and <code>role: &quot;tool&quot;</code>{" "}
          results with <code>tool_call_id</code>. Replies carry{" "}
          <code>choices[0].message.tool_calls</code> (ids, arguments as a JSON
          string) and <code>finish_reason: &quot;tool_calls&quot;</code>;
          streamed, they arrive as <code>delta.tool_calls</code> chunks, and{" "}
          <code>stream_options.include_usage</code> adds a usage chunk (token
          counts are estimated at about 4 characters a token). Works with the
          OpenAI SDKs, LangChain <code>bindTools</code>, the Vercel AI SDK,
          n8n&apos;s AI Agent, LiteLLM and opencode.
        </P>
        <P>
          Tool-capable models: <code>qwen3:4b</code>,{" "}
          <code>nemotron-3-nano:4b</code>, <code>qwen2.5-coder:7b</code>{" "}
          (tested on a node), and the same families at other sizes:{" "}
          <code>qwen3*</code>, <code>qwen3-coder</code>,{" "}
          <code>qwen2.5-coder:14b</code>, <code>qwen3.5</code> builds,{" "}
          <code>devstral</code>, <code>llama3.1+</code>,{" "}
          <code>mistral-nemo</code>. With <code>auto</code> a request with
          tools goes to the best tool-capable model online and moves to the
          next one if a node is busy. A request with tools for any other
          model is refused with a 400 naming the ones that work, so tools are
          never dropped silently. Every model uses the{" "}
          <code>&lt;tool_call&gt;</code> format the Qwen and Hermes families
          are trained on (what Ollama&apos;s own templates render), translated
          to and from OpenAI fields at c0mpute.com, so every node version
          serves tool requests. Each call is one ordinary chat job, billed the
          same as a chat turn; a reply with an unreadable tool call gets one
          repair retry.
        </P>
        <Code>
{`# 1. Offer a tool; the model asks for it
curl -sS https://c0mpute.com/v1/chat/completions \\
  -H "Authorization: Bearer $C0MPUTE_KEY" -H "Content-Type: application/json" \\
  -d '{"model": "auto",
       "messages": [{"role": "user", "content": "What is the weather in Paris?"}],
       "tools": [{"type": "function", "function": {
         "name": "get_weather", "description": "Current weather for a city",
         "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}}}]}'
# -> choices[0].finish_reason = "tool_calls"
#    choices[0].message.tool_calls = [{"id": "call_abc...", "type": "function",
#      "function": {"name": "get_weather", "arguments": "{\\"city\\":\\"Paris\\"}"}}]

# 2. Run the tool yourself, send the result back with the same id
curl -sS https://c0mpute.com/v1/chat/completions \\
  -H "Authorization: Bearer $C0MPUTE_KEY" -H "Content-Type: application/json" \\
  -d '{"model": "auto",
       "messages": [
         {"role": "user", "content": "What is the weather in Paris?"},
         {"role": "assistant", "content": null, "tool_calls": [{"id": "call_abc", "type": "function",
           "function": {"name": "get_weather", "arguments": "{\\"city\\":\\"Paris\\"}"}}]},
         {"role": "tool", "tool_call_id": "call_abc", "content": "{\\"temp_c\\": 17, \\"conditions\\": \\"light rain\\"}"}],
       "tools": [{"type": "function", "function": {
         "name": "get_weather", "description": "Current weather for a city",
         "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}}}]}'
# -> choices[0].message.content = "It is 17 C with light rain in Paris."`}
        </Code>
      </Section>

      <Section h="decide" title="[ decide API: typed answers, not text ]">
        <P>
          <code>POST /api/v1/decide</code> answers typed questions about a{" "}
          <code>state</code> (text or JSON) with values code can branch on,
          so there is no prose to parse. Three question types:{" "}
          <code>choice</code> (one of <code>options</code>), <code>score</code>{" "}
          (an integer from <code>min</code> to <code>max</code>, default 0 to
          10) and <code>bool</code>. Up to 20 questions per call.
        </P>
        <Code>
          {`curl -sS https://c0mpute.com/api/v1/decide \\
  -H "authorization: Bearer $C0MPUTE_API_KEY" -H "content-type: application/json" \\
  -d '{"state":"I was charged twice and nobody answers!",
       "questions":{
         "team":{"type":"choice","question":"Who owns this ticket?","options":["billing","support","sales"]},
         "anger":{"type":"score","question":"How angry is the customer?","min":0,"max":10},
         "urgent":{"type":"bool","question":"Does it need a reply today?"}}}'

{"answers":{
   "team":{"type":"choice","choice":"billing","probabilities":{"billing":0.8,"support":0.2,"sales":0},"confidence":0.8,"votes":5},
   "anger":{"type":"score","score":8.2,"probabilities":{"8":0.8,"9":0.2},"confidence":0.8,"votes":5},
   "urgent":{"type":"bool","value":true,"probability":1,"confidence":1,"votes":5}},
 "method":"vote_share","samples":5,"samples_ok":5, ...}`}
        </Code>
        <P>
          <b>What the numbers mean.</b> <code>probabilities</code> and{" "}
          <code>confidence</code> are vote shares: the questions are asked{" "}
          <code>samples</code> times (1 to 9, default 5) and each valid answer
          is one vote. They are not calibrated model probabilities and move in
          steps of 1/samples; with <code>samples: 1</code> they are{" "}
          <code>null</code>. Each sample is billed as one text call: c0mpute
          first, a paid fallback at 1.25x list price when the network is slow.
          The same call is the MCP tool <code>decide</code>.
        </P>
      </Section>

      <Section h="embeddings" title="[ embeddings &amp; rerank API (models c0mpute hosts) ]">
        <P>
          Open embedding, sparse and reranking models hosted by c0mpute nodes
          themselves, with c0mpute&apos;s own runtime; the weights come from
          c0mpute storage, every file checked against its committed hash. Every
          model, its license and its live status is on{" "}
          <a href="/models">/models</a> (as data: <a href="/models.json">/models.json</a>);
          only commercially licensed models are offered. Install one with a
          click on /models, <code>POST /v1/models/&#123;id&#125;/load</code> or{" "}
          <code>c0mpute models load &lt;id&gt;</code>: the network picks a node
          with room for it and shows the install&apos;s progress. A call for a
          model no node holds installs it first (up to a couple of minutes).
          Billed to your compute balance per call by the tokens the model
          read: embeddings (dense and sparse) $0.02 / 1M input tokens, rerank
          $0.03 / 1M tokens, extraction $0.05 / 1M tokens. Every answer carries <code>x_c0mpute</code> (cost,
          serving node, job). Models that take a picture, a recording or numbers
          (background removal, upscaling, photo to 3D, detection, speakers,
          forecasts) are at <a href="/tasks">/tasks</a>, priced per run through{" "}
          <code>POST /v1/tasks/&#123;task&#125;</code>. CLIP/SigLIP, OCR, detection and speech models
          follow in later phases.
        </P>
        <Code>
{`# OpenAI-compatible embeddings (any OpenAI SDK with base_url=https://c0mpute.com/v1)
curl -sS https://c0mpute.com/v1/embeddings \\
  -H "Authorization: Bearer $C0MPUTE_KEY" -H "Content-Type: application/json" \\
  -d '{"model": "sentence-transformers/all-MiniLM-L6-v2", "input": ["The cat sat on the mat.", "Quarterly revenue grew."]}'
# -> {"object":"list","data":[{"object":"embedding","index":0,"embedding":[...384 floats]}, ...],"usage":{...}}

# Sparse (SPLADE) embeddings: same endpoint, {indices, values} per input
curl -sS https://c0mpute.com/v1/embeddings \\
  -H "Authorization: Bearer $C0MPUTE_KEY" -H "Content-Type: application/json" \\
  -d '{"model": "rasyosef/splade-mini", "input": ["hybrid search"], "input_type": "query"}'
# -> {"data":[{"object":"sparse_embedding","index":0,"embedding":{"indices":[...],"values":[...]}}],"dimensions":30522, ...}

# Rerank (Cohere / Jina shape)
curl -sS https://c0mpute.com/v1/rerank \\
  -H "Authorization: Bearer $C0MPUTE_KEY" -H "Content-Type: application/json" \\
  -d '{"model": "Alibaba-NLP/gte-reranker-modernbert-base", "query": "what is a cat?",
       "documents": ["A cat is a small feline.", "Stocks rose today."], "top_n": 1}'
# -> {"results":[{"index":0,"relevance_score":0.97}], ...}

# Find entities (GLiNER), or score labels (zero-shot models), with labels you name
curl -sS https://c0mpute.com/v1/extract \\
  -H "Authorization: Bearer $C0MPUTE_KEY" -H "Content-Type: application/json" \\
  -d '{"model": "urchade/gliner_small-v2.1", "input": "Marie Curie was born in Warsaw.", "labels": ["person", "location"]}'
# -> {"data":[{"index":0,"entities":[{"text":"Marie Curie","label":"person","start":0,"end":11,"score":0.98}, ...]}], ...}

# Install a model ahead of time; follow its progress as server-sent events
curl -sS -X POST https://c0mpute.com/v1/models/BAAI/bge-reranker-v2-m3/load -H "Authorization: Bearer $C0MPUTE_KEY"
curl -sSN https://c0mpute.com/v1/models/BAAI/bge-reranker-v2-m3/load/events -H "Authorization: Bearer $C0MPUTE_KEY"`}
        </Code>
      </Section>

      <Section h="tools" title="[ c0mpute tools: server-run tools ]">
        <P>
          Add <code>&quot;c0mpute_tools&quot;: [&quot;github.*&quot;, &quot;nichedb.search&quot;]</code> (or <code>true</code>) to a chat
          request and the server runs the tool loop itself, up to 8 model steps (<code>c0mpute_tool_options.max_steps</code>,
          at most 16), with your linked accounts and the keyless instant tools. The reply is a normal completion plus{" "}
          <code>x_c0mpute_tools</code> (steps, why it stopped, cost, and a trace of every call). Client <code>tools</code>{" "}
          still work alongside: a call to one of yours comes back as <code>tool_calls</code>. Catalog, pricing and the
          per-account MCP URL: <Link href="/tools">/tools</Link>; link accounts at <Link href="/account/connections">/account/connections</Link>.
        </P>
        <Code>
          {`curl https://c0mpute.com/v1/chat/completions \\
  -H "Authorization: Bearer $C0MPUTE_KEY" -H "Content-Type: application/json" \\
  -d '{"model": "auto", "messages": [{"role": "user", "content": "Is example.com on a blocklist?"}],
       "c0mpute_tools": ["threatcrush.reputation"]}'
curl https://c0mpute.com/v1/tools/execute -H "Authorization: Bearer $C0MPUTE_KEY" \\
  -H "Content-Type: application/json" -d '{"tool": "nichedb.search", "args": {"q": "bun"}}'
c0mpute connections add github --token github_pat_...   # c0mpute tools run github.list_repos`}
        </Code>
      </Section>

      <Section h="house-lane" title="[ private house lane ]">
        <P>
          On the open network the node that wins a job decrypts and runs the prompt, so its operator could read it.
          For prompts that must not leave our hands (health records, finances), send{" "}
          <code>x-c0mpute-lane: house</code> (or <code>&quot;c0mpute&quot;: {"{"} &quot;lane&quot;: &quot;house&quot; {"}"}</code>{" "}
          in the body). The request then runs <b>only</b> on a node Profullstack operates, through an Infernet house-lane
          reservation; never on a third-party node, never on the free tier, never on a fallback.
        </P>
        <P>
          It is <b>paid only</b>: each answer is billed to your compute balance at the normal per-token price, and with no
          balance you get <code>402 balance_required</code> (top up at <Link href="/checkout">/checkout</Link>). If the
          house node is down you get <code>503 house_lane_unavailable</code> and nothing else runs it. Plain chat only (no
          tools, plugins or stored runs); <code>model</code> is ignored. Answers carry <code>x-c0mpute-lane: house</code>{" "}
          and <code>x_c0mpute.charged_usd</code>.
        </P>
        <P>
          <b>Who sees what:</b> the app that sent the prompt; c0mpute.com and Infernet in memory while relaying (not
          logged); Infernet holds it encrypted in its job queue only while the job runs, then deletes the prompt, the answer
          and the token stream (it keeps model, node, timestamps, token counts and the charge); and the house node that
          runs the model. No other operator. Apps can act for you with an OAuth key of scope <code>inference</code>{" "}
          (chat billed to your balance, and reading that balance; nothing else), revocable with{" "}
          <code>POST /api/oauth/revoke</code>.
        </P>
        <Code>
          {`curl https://c0mpute.com/v1/chat/completions \\
  -H "Authorization: Bearer $C0MPUTE_KEY" -H "x-c0mpute-lane: house" \\
  -H "content-type: application/json" \\
  -d '{"messages":[{"role":"user","content":"Explain HbA1c 6.1% in plain words."}],"max_tokens":300}'`}
        </Code>
      </Section>

      <Section h="chat-commands" title="[ chat commands ]">
        <P>
          In <Link href="/chat">c0mpute.com/chat</Link> (and{" "}
          <code>c0mpute chat</code> / <code>c0mpute tui</code>) a line that
          starts with <code>/</code> is a command, never a message to the model;
          an unknown one answers with this list. <code>/video &lt;prompt&gt;</code>{" "}
          (also <code>/clip</code>, <code>/vid</code>) starts a clip through the
          API below and shows a card with its stage, place in line and ETA until
          the MP4 plays inline; it keeps polling across a page reload. In 18+
          mode it asks for an adult clip, which renders blurred until clicked.
        </P>
        <Code>{commandList()}</Code>
      </Section>

      <Section h="prompt-commands" title="[ prompt commands: /analyze, the finance, marketing and creator packs ]">
        <P>
          Some commands are prompts, defined as markdown files in the repo&apos;s{" "}
          <code>commands/</code> directory (frontmatter <code>name</code>,{" "}
          <code>description</code>, <code>argument-hint</code>). They do go to
          the model: the server expands <code>/analyze &lt;question&gt;</code>{" "}
          into the command&apos;s instructions (added to the system turn) plus
          your question, then runs a normal turn with your chat plugins as
          tools. The expansion happens on the server, so it works the same in
          the web chat (type <code>/</code> for the list), <code>c0mpute chat
          &quot;/analyze ...&quot;</code>, the TUI, <code>POST /v1/chat/completions</code>{" "}
          and the MCP <code>chat</code> tool. The list is public at{" "}
          <code>GET /api/v1/chat/commands</code>. <code>/cashflow</code>,{" "}
          <code>/runway</code>, <code>/pnl</code>, <code>/spend</code>,{" "}
          <code>/forecast</code> and <code>/board</code> are the{" "}
          <Link href="/advisor/finance">Agentic Advisor: Finance</Link> pack:
          they read your Mercury, CoinPay or QuickBooks plugin, or a pasted CSV,
          validate the numbers and end with &quot;Analysis, not financial, tax
          or legal advice.&quot; <code>/positioning</code>, <code>/campaign</code>,{" "}
          <code>/posts</code>, <code>/seo</code>, <code>/emails</code>,{" "}
          <code>/funnel</code> and <code>/competitors</code> are the{" "}
          <Link href="/advisor/marketing">Agentic Advisor: Marketing</Link> pack:
          they work from the product, page text and numbers you give them and
          end with &quot;Draft by AI: check facts, figures and claims before
          you publish.&quot; <code>/shorts</code>, <code>/carousel</code>,{" "}
          <code>/article</code>, <code>/siteaudit</code>, <code>/aicheck</code>{" "}
          and <code>/replies</code> are the{" "}
          <Link href="/advisor/creator">Agentic Advisor: Creator</Link> pack:
          clips from a timestamped transcript, photo carousels, scored SEO
          articles, site audits, AI-tell checks and replies in your voice; they
          never post and end with &quot;Draft by AI: check facts, quotes and
          claims before you post.&quot; All are listed at{" "}
          <Link href="/advisors">/advisors</Link>. To add a command, add one file to{" "}
          <code>commands/</code> and run{" "}
          <code>bun scripts/gen-chat-commands.ts</code>.
        </P>
      </Section>

      <Section h="videos" title="[ generate video (API) ]">
        <P>
          <code>POST /api/v1/videos</code> renders a clip on c0mpute workers:
          by default 30 seconds on Wan 2.2 5B, planned as 5 second shots of the
          same subjects and cut together (<code>seconds</code> 5 to 60, or a
          length in the prompt; <code>vertical: true</code> for 9:16;{" "}
          <code>model: &quot;wan2.1-t2v-1.3b&quot;</code> is a quick 2 second CPU
          draft). The network queues each shot for up to 2 hours. Authenticate
          with an API key from the chat&apos;s keys tab. It answers 202 with a
          status URL; send <code>Prefer: wait=N</code> (up to 7200 seconds) to
          get the MP4 in the same response when it finishes within N seconds,
          else the same 202. Billed per shot to your compute balance, or one
          free daily query.
        </P>
        <Code>
{`# An API key (c0k_...) from the chat's keys tab
export C0MPUTE_KEY=...

# Start a clip and hold the request until it is ready (up to 2 h)
curl -sS https://c0mpute.com/api/v1/videos \
  -H "Authorization: Bearer $C0MPUTE_KEY" \
  -H "Content-Type: application/json" \
  -H "Prefer: wait=7200" \
  -d '{"prompt": "YOUR PROMPT HERE"}' \
  -o clip.mp4 -w '%{http_code}\n'

# Or start it and poll
curl -sS https://c0mpute.com/api/v1/videos -H "Authorization: Bearer $C0MPUTE_KEY" \
  -H "Content-Type: application/json" -d '{"prompt": "YOUR PROMPT HERE"}'
# -> 202 {"id":"<id>","status":"pending","poll":"/api/v1/videos/<id>","video":"/api/v1/videos/<id>/video"}
curl -sS https://c0mpute.com/api/v1/videos/<id> -H "Authorization: Bearer $C0MPUTE_KEY"
curl -sS https://c0mpute.com/api/v1/videos/<id>/video -H "Authorization: Bearer $C0MPUTE_KEY" -o clip.mp4`}
        </Code>
        <P>
          Body: <code>prompt</code> (required), <code>model</code>{" "}
          (<code>wan2.1-t2v-1.3b</code> default, or <code>wan2.2-ti2v-5b</code>{" "}
          on GPU nodes), <code>negative_prompt</code>, <code>seed</code>,{" "}
          <code>adult</code>. Text to video only. If a 202 comes back before
          N seconds have passed, the hold was cut short by a proxy: keep polling
          the status URL. Every request passes the content policy (see{" "}
          <Link href="/terms">terms</Link>): sexual content involving minors or
          real, identifiable people is always refused, and{" "}
          <code>adult: true</code> needs an account with the 18+ attestation and
          a paid balance.
        </P>
      </Section>

      <Section h="temporal" title="[ temporal policies ]">
        <P>
          Train and serve small liquid neural networks (CfC, LTC) and GRU
          baselines that predict the next UI action, on workers you trust.
          Full guide: <a href="/temporal">c0mpute.com/temporal</a>.
        </P>
        <Code>
{`c0mpute infernet temporal serve --train
c0mpute infernet temporal train --dataset bundle.json --output ./model --family cfc --baseline gru --worker <peer-id> --yes
c0mpute infernet temporal predict --session s1 --model sha256:<hash> --input step.json`}
        </Code>
      </Section>

      <Section h="reserve" title="[ reserve a node ]">
        <P>
          Infernet managed endpoints reserve one identified GPU operator
          with an exact set of models, by the hour. You get your own API
          keys, rate limits and usage reports, and pay only for hours that
          pass the uptime checks. Every <code>infernet reservation</code>{" "}
          command works through <code>c0mpute infernet</code>.
        </P>
        <Code>
{`c0mpute infernet reservation pricing        # price list by GPU class
c0mpute infernet reservation create --name N --operator O --models m1,m2
c0mpute infernet reservation key-issue <id> --label customer-a
c0mpute infernet reservation report <id>
c0mpute infernet reservation --help`}
        </Code>
      </Section>

      <Section h="autoscale" title="[ autoscale rented nodes ]">
        <P>
          Opt-in, for GPU nodes you <em>rent</em> by the hour (Vast.ai,
          SaladCloud, ...). <code>c0mpute autoscale</code> stops the rented
          instance when the network has no work for it and starts it again as
          soon as jobs for its models are waiting. A box you own saves nothing
          by stopping, so leave those out.
        </P>
        <P>
          Run it on any always-on machine you own (a home server, a fixed
          node), never on the rented box itself: it has to be awake to start
          the box again. Your cloud provider&apos;s API key stays on that
          machine, in a file or an environment variable. c0mpute.com never
          sees it: the CLI only reports the node&apos;s state to your{" "}
          <a href="/dashboard/nodes">dashboard</a> with your{" "}
          <code>C0MPUTE_API_KEY</code>.
        </P>
        <Code>
{`c0mpute autoscale init        # writes ~/.config/c0mpute/autoscale.toml (0600)
c0mpute autoscale once        # one decision per node, then exit
c0mpute autoscale run         # keep deciding (every minute)
c0mpute autoscale status      # each node: state, idle time, demand, saved`}
        </Code>
        <Code>
{`report = true            # send state to your c0mpute.com dashboard (needs C0MPUTE_API_KEY)

[[node]]
name = "vast-3060"
provider = "vast"         # vast | salad | thunder (thunder: status only, no native stop)
instance = "61205210"
node = "sdNT3kCN"         # board id or peer id
models = ["eriktonon/qwen3.8-uncensored:9b"]
api_key_file = "~/.config/c0mpute/vast.key"
idle_minutes = 20
min_run_minutes = 15
boot_timeout_minutes = 8
# busy_cmd = "~/bin/gpu-busy.sh"   # optional: exit 1 = idle; exit 0 or any failure = busy (never stop)
# pre_stop_cmd = "~/bin/stop-worker.sh"   # optional: run right before a stop
# dry_run = true          # watch only: log what it would do, never start/stop/rent

# [node.replace]          # vast only: rent a replacement if a start never comes up
# max_usd_per_hour = 0.12
# gpus = ["RTX 3060", "RTX 3070", "RTX 4060 Ti"]
# min_gpu_ram_gb = 12
# min_reliability = 0.98
# disk_gb = 60
# image = "nvidia/cuda:12.4.1-runtime-ubuntu22.04"
# onstart_file = "~/.config/c0mpute/vast-onstart.sh"
# identity_file = "~/.config/c0mpute/node-identity.key"   # keep the node id: sent as $C0MPUTE_IDENTITY_KEY_B64, your onstart writes it`}
        </Code>
        <P>
          <b>Stop</b> when all of these hold: the node has had no job for{" "}
          <code>idle_minutes</code>, nothing is in flight on it, the network
          has no waiting or recent demand for its models,{" "}
          <code>busy_cmd</code> (if set) says idle, and it has run at least{" "}
          <code>min_run_minutes</code> since it was started.{" "}
          <b>Start</b> at once when the network has offers for its models
          (waiting, or in the last 2 minutes) or recent demand nobody served.
          The demand comes from the status aggregators (
          <code>GET /api/v1/autoscale/signal?node=&lt;id&gt;&amp;models=a,b</code>
          ), which watch every job offer on the network.
        </P>
        <P>
          Providers: on Vast.ai a stopped instance still bills its disk, and
          its GPU can go to another renter while it is stopped, so a start can
          fail; set <code>[node.replace]</code> and the CLI rents a matching
          offer under your price cap after <code>boot_timeout_minutes</code>{" "}
          and destroys the old instance only once the new one serves.
          SaladCloud container groups are stopped and started. Thunder Compute
          has no native stop (only snapshot and delete), so it is status only
          for now.
        </P>
        <Code>
{`# ~/.config/systemd/user/c0mpute-autoscale.service
[Unit]
Description=c0mpute autoscale: stop idle rented nodes, start them on demand
After=network-online.target

[Service]
EnvironmentFile=-%h/.config/c0mpute/autoscale.env   # C0MPUTE_API_KEY=... (0600)
ExecStart=%h/.c0mpute/bin/c0mpute autoscale run
Restart=always
RestartSec=30

[Install]
WantedBy=default.target

# then: systemctl --user enable --now c0mpute-autoscale
#       loginctl enable-linger $USER     # keep it running after you log out`}
        </Code>
        <P>
          The <a href="/dashboard/nodes">dashboard</a> shows each autoscaled
          node&apos;s state (running, stopped, starting, ...), its last
          change and why, and what stopping it has saved. Full reference:{" "}
          <a href="https://github.com/profullstack/c0mpute/blob/master/docs/autoscale.md">docs/autoscale.md</a>.
        </P>
      </Section>

      <Section h="crawl" title="[ distributed scraping ]">
        <P>
          <code>crawl.fetch</code> fetches one public page from a worker&apos;s
          own connection: a static <code>GET</code> (no JavaScript), robots.txt
          honoured, public addresses only (re-checked on every redirect), 1 MiB
          per page, 15 s default and 30 s maximum. Every worker takes crawl
          jobs by default, up to 8 at once. Send one job per URL through the
          jobs bridge and each URL gets its own auction, so a list of pages
          spreads over the network&apos;s workers and their IPs.
        </P>
        <Code>
{`# one page, no bridge
c0mpute crawl fetch https://example.com/ --max-price 0.01
c0mpute crawl fetch https://mysite.example/ --ignore-robots   # only a site you own

# many pages: start a buyer bridge (runs up to 32 jobs at once)
export C0MPUTE_JOBS_TOKEN=$(openssl rand -hex 24)
c0mpute jobs serve --listen 127.0.0.1:8788 --max-price 0.01

# one request per URL
curl -s http://127.0.0.1:8788/v1/jobs \\
  -H "Authorization: Bearer $C0MPUTE_JOBS_TOKEN" \\
  -d '{"workload": "crawl.fetch",
       "spec": {"v": 1, "url": "https://example.com/",
                "headers": {"accept-language": "en"}, "timeout_ms": 20000},
       "max_price": 0.005, "timeout_ms": 60000}'
# {"job_id":"…","worker":"12D3KooW…","price":0.0,"output_hash":"…",
#  "result":{"v":1,"ok":true,"duration_ms":412,
#            "output":{"url":"https://example.com/","status":200,"headers":{…},"body":"<!doctype html>…"}}}

# fan a list out, 8 in flight
grep -v '^#' urls.txt | xargs -P 8 -I{} curl -s http://127.0.0.1:8788/v1/jobs \\
  -H "Authorization: Bearer $C0MPUTE_JOBS_TOKEN" \\
  -d '{"workload":"crawl.fetch","spec":{"v":1,"url":"{}"}}' \\
  | jq -c '{url: .result.output.url, worker, status: .result.output.status}'`}
        </Code>
        <P>
          Request: <code>workload</code>, <code>spec</code> (<code>v</code>,{" "}
          <code>url</code>, optional <code>headers</code>,{" "}
          <code>timeout_ms</code>, <code>ignore_robots</code>), optional{" "}
          <code>max_price</code> (may only lower the bridge&apos;s{" "}
          <code>--max-price</code>), <code>allow_peers</code> and{" "}
          <code>timeout_ms</code> for the whole job (1 s to 300 s). A refused
          or failed fetch answers 200 with <code>&quot;ok&quot;: false</code>{" "}
          and an <code>error</code>. Bridge errors are{" "}
          <code>{`{"error": "<code>", "detail": "…"}`}</code>: 401{" "}
          <code>unauthorized</code>, 503 <code>no_bids</code>, 502{" "}
          <code>worker_failed</code>, 504 <code>timeout</code>; a retry is a
          fresh auction. The worker sees the URL and headers, so keep secrets
          out or pin trusted workers with <code>allow_peers</code>. Runnable
          script:{" "}
          <a href="https://github.com/profullstack/c0mpute/tree/master/examples/distributed-scraper">
            examples/distributed-scraper
          </a>
          .
        </P>
      </Section>

      <Section h="screenshot" title="[ page screenshots ]">
        <P>
          <code>crawl.screenshot</code> takes a PNG, JPEG or WebP screenshot of
          one public page with a worker&apos;s own headless Chromium and
          returns the image with the final URL (after redirects), the HTTP
          status, the page title and load timing. Only nodes where a Chromium
          started headless <em>with its sandbox</em> advertise it (
          <code>c0mpute:crawl:screenshot</code>); install one with{" "}
          <code>apt install chromium</code> or{" "}
          <code>npx playwright install chromium-headless-shell</code> and
          restart the worker. Each job gets a fresh browser profile, and all
          of its traffic goes through a proxy that connects only to public
          addresses (checked again on every redirect and subresource), on
          ports 80, 443 or 1024+. robots.txt Disallow is honoured for the
          page&apos;s path; downloads are denied; 60 s, 64 MiB transferred and
          an 8 MiB image at most.
        </P>
        <Code>
{`# CLI: one screenshot through the network
c0mpute crawl screenshot https://example.com -o example.png
c0mpute crawl screenshot https://example.com --full-page --format jpeg --quality 70 -o page.jpg
c0mpute crawl screenshot https://adult.example/ --adult -o adult-page.png

# c0mpute.com API (c0k_ key, or x402 per call): tool crawl.screenshot
curl -s https://c0mpute.com/v1/tools/execute \\
  -H "Authorization: Bearer $C0MPUTE_API_KEY" -H "content-type: application/json" \\
  -d '{"tool":"crawl.screenshot","args":{"url":"https://example.com","width":1440,"height":900,"format":"png"}}'
# Add "adult":true inside args for an 18+ page; only opted-in nodes can receive it.
# {"ok":true,"call_id":"…","tool":"crawl.screenshot","cost_usd":0.0048,"result":{
#   "url":"https://example.com/","final_url":"https://example.com/","status":200,"title":"Example Domain",
#   "format":"png","mime":"image/png","width":1440,"height":900,"full_page":false,"size":20311,
#   "sha256":"…","load_event":true,"timing":{"navigate_ms":412,"ttfb_ms":180,"dom_content_loaded_ms":230,"load_ms":240},
#   "bytes_transferred":4012,"duration_ms":1650,"job_id":"…","worker_peer_id":"12D3KooW…","image_base64":"iVBORw0…"}}

# your own gateway (c0mpute speech serve): JSON, or the raw image with Accept: image/*
curl -s http://127.0.0.1:8787/v1/screenshot -H "Authorization: Bearer $SPEECH_TOKEN" \\
  -H "accept: image/png" -d '{"url":"https://example.com"}' -o example.png

# jobs bridge (c0mpute jobs serve)
curl -s http://127.0.0.1:8788/v1/jobs -H "Authorization: Bearer $C0MPUTE_JOBS_TOKEN" \\
  -d '{"workload":"crawl.screenshot","spec":{"v":1,"url":"https://example.com"},"max_price":0.01}'`}
        </Code>
        <P>
          Arguments: <code>url</code> (required, http/https),{" "}
          <code>width</code> 320-3840 (1440), <code>height</code> 240-4320
          (900), <code>full_page</code> (up to 16384 px tall),{" "}
          <code>format</code> png | jpeg | webp, <code>quality</code> 1-100
          (JPEG/WebP, 80), <code>wait_ms</code> settle time after load (500,
          max 10000), <code>timeout_ms</code> 5000-60000 (30000),{" "}
          <code>user_agent</code>, and <code>adult</code> (default false). Set
          <code>adult:true</code> for an 18+ page; the auction requires the
          separate <code>c0mpute:crawl:adult</code> capability, advertised only
          by nodes whose operators enabled <code>[adult] crawl = true</code>.
          Use <code>c0mpute crawl adult on|off|status</code> on a node to
          manage that setting (worker restart applies it). A page the worker could not shoot
          (robots.txt, a non-public address, a navigation error) is an error
          with the reason and is not charged. Pricing on c0mpute.com: the first
          25 successful tool calls per account per UTC day are free, shared
          across its API keys and MCP sessions. After that, a successful
          screenshot is $0.0048, charged to the account balance; failed calls
          are not charged or counted. Without an account, an instant call can
          be paid with x402.
        </P>
      </Section>

      <Section h="dbml" title="[ database schemas: dbml ]">
        <P>
          The <a href="https://dbml.db.pit.world">dbml.db</a> engine, served by
          c0mpute nodes: validate, parse, summarize, review (score 0-100 with
          findings), format, DBML to SQL (postgres, mysql, mssql, oracle) and
          SQL to DBML (also snowflake, Rails schema.rb, json). Every node runs
          the <code>dbml</code> role by default (it needs node 18+ or bun; the
          engine is inside the binary; turn it off with{" "}
          <code>C0MPUTE_DBML=0</code> or <code>[dbml] enabled = false</code>).
          Answers are deterministic, so c0mpute.com re-runs every answer from a
          new node and 1 in 10 after that; a node that answers wrong is cut off.
        </P>
        <P>
          Price: <strong>$0.001 per successful call</strong> from your c0mpute
          balance, the first 10 calls a day free. Nothing is charged for bad
          input, a schema that does not parse (422), or a call no node took
          (c0mpute.com answers it itself). The node that served it keeps 95%,
          the house 5%. <code>rules</code> and <code>syntax</code> are free and
          need no sign-in. <code>GET /api/v1/dbml/price</code> has the numbers
          and how many nodes are online.
        </P>
        <Code>
{`# API (same bodies and answers as dbml.db, plus "c0mpute": {served_by, cost_usd, free_left, ...})
curl -s https://c0mpute.com/api/v1/dbml/review -H "Authorization: Bearer $C0MPUTE_API_KEY" \\
  -H 'content-type: application/json' -d '{"dbml":"Table users { id int [pk]\\n email varchar }"}'
curl -s 'https://c0mpute.com/api/v1/dbml/dbml-to-sql?dialect=mysql' -H "Authorization: Bearer $C0MPUTE_API_KEY" \\
  -H 'content-type: text/plain' --data-binary @schema.dbml

# MCP: validate_dbml, parse_dbml, summarize_dbml, review_dbml, format_dbml,
# dbml_to_sql, sql_to_dbml, scaffold_dbml, list_review_rules, dbml_syntax
claude mcp add --transport http c0mpute https://c0mpute.com/api/mcp

# CLI (c0mpute login first; --local runs this binary's own engine, free and offline)
c0mpute dbml validate schema.dbml
c0mpute dbml review schema.dbml
c0mpute dbml to-sql schema.dbml --dialect postgres
c0mpute dbml from-sql dump.sql --dialect mysql`}
        </Code>
        <P>
          <strong>Clean-room app cloning, step one.</strong>{" "}
          <code>c0mpute dbml scaffold</code> takes a database schema (SQL DDL,
          schema.rb or DBML) and writes a canonical DBML model, its review, and
          up/down migrations for a <code>c0mpute apps deploy</code> backend
          (SQLite by default, which apps keep their state in; or{" "}
          <code>--target postgres|mysql|mssql|oracle</code>). Clean-room means
          schema and behaviour only: never the original app&apos;s source code
          and never its data (inputs with INSERT/COPY rows are refused). Write
          the new backend from what the app does and this model.
        </P>
        <Code>
{`c0mpute dbml scaffold schema.sql --name shop --out ./shop
#   ./shop/schema.dbml                        the model you own from here on
#   ./shop/review.json, ./shop/REVIEW.txt     fix the errors, scaffold again
#   ./shop/migrations/0001_init.up.sql        apply at backend start
#   ./shop/migrations/0001_init.down.sql`}
        </Code>
      </Section>

      <Section h="containers" title="[ remote builds: build and run on another node ]">
        <P>
          <code>c0mpute build</code> and <code>c0mpute run</code> send a docker build, or one command in a container, to a
          builder you trust and bring the result back: the image, or the files you name. There is no git step and no registry,
          the input is any directory. Use it to keep heavy builds off a small or busy machine.
        </P>
        <Code>
{`# on the builder (docker + buildx, a big disk): add "containers" to roles in config.toml, then
c0mpute containers allow <buyer peer id>
c0mpute worker restart

# on the machine that wants the build
c0mpute containers id                          # the peer id the builder must allow
c0mpute containers add-builder /ip4/<ip>/tcp/46347/p2p/<builder peer id>
c0mpute build . --load -t myapp:latest         # built remotely, loaded here
c0mpute run --build . --out coverage -- make test`}
        </Code>
        <P>
          Closed by default, both ways: a builder serves only the buyers it allowed, and a buyer sends jobs only to the builders
          it named. A build runs your Dockerfile with network access, so use your own nodes for anything that matters. Limits,
          the egress guard and the HTTP bridge are in{" "}
          <a href="https://github.com/profullstack/c0mpute/blob/master/docs/container-jobs.md">docs/container-jobs.md</a>.
        </P>
      </Section>

      <Section h="ci" title="[ ci: build and test jobs without GitHub Actions ]">
        <P>
          <code>c0mpute ci</code> (c0mpute 0.3.197 and later) runs a repository&apos;s build and test jobs on your builders.
          Jobs are declared once, in the <code>[ci]</code> table of <code>c0mpute.toml</code>, and each one runs as a container
          job with the commit&apos;s tree copied in. There is no runner service to install and no minutes to buy: a builder is
          any node with docker and the <code>containers</code> role (see <a href="#containers">remote builds</a>).
        </P>
        <Code>
{`# c0mpute.toml at the repo root
[ci]
image = "node:22"

[ci.jobs.test]
run = ["npm ci", "npm test"]      # steps; the first failure stops the job

[ci.jobs.image]
dockerfile = "Dockerfile"         # no run: the job passes when it builds
needs = ["test"]`}
        </Code>
        <Code>
{`c0mpute ci init                  # write a starter [ci] guessed from the project
c0mpute ci list                  # the jobs, in run order
c0mpute ci run                   # run them; exits 1 when a job fails
c0mpute ci run --job test --artifacts out
c0mpute ci run --ref v1.2.0      # exactly that commit`}
        </Code>
        <ul className="text-sm leading-6 list-disc pl-5 space-y-1">
          <li>
            <b>On your machine.</b> In a git repository <code>ci run</code> tests HEAD plus your uncommitted changes to tracked
            files; <code>--ref</code> tests one commit exactly.
          </li>
          <li>
            <b>On push to c0mpute git hosting.</b> A push that moves the default branch runs the jobs before it returns, and an{" "}
            <code>[app]</code> in the same commit deploys only when they pass. Turn it off for one repo with{" "}
            <code>git config c0mpute.ci false</code>.
          </li>
          <li>
            <b>For repos on GitHub.</b> <code>c0mpute ci watch owner/repo</code> polls the default branch and open pull requests
            from the repository itself and reports each job as a commit status named <code>c0mpute/&lt;job&gt;</code>, which is
            what a pull request shows as its checks. A pull request from a fork is never run. It needs a token that may write
            commit statuses (<code>GH_TOKEN</code>, <code>GITHUB_TOKEN</code> or a signed-in <code>gh</code>).
          </li>
        </ul>
        <Code>
{`c0mpute ci run --ref HEAD --github-status     # one commit, reported to GitHub
c0mpute ci watch acme/api acme/web             # every new commit, as a service
c0mpute ci watch acme/api --once               # one pass, for cron`}
        </Code>
        <P>
          A job sees the tree at <code>/work</code> and <code>CI=true</code>, <code>C0MPUTE_CI_JOB</code>,{" "}
          <code>C0MPUTE_SHA</code>. Variables passed with <code>-e KEY=VALUE</code> are readable by the builder, so pass secrets
          only to builders you own. Not there yet: files handed from one job to the next, matrix builds, service containers,
          and reading <code>.github/workflows</code>. The full <code>[ci]</code> reference is in{" "}
          <a href="https://github.com/profullstack/c0mpute/blob/master/docs/ci.md">docs/ci.md</a>.
        </P>
      </Section>

      <Section h="jobs" title="[ track jobs ]">
        <Code>
{`c0mpute job status <job-id>          # one-shot status
c0mpute job logs <job-id> --follow   # tail logs
c0mpute job cancel <job-id>          # cancel queued/running
c0mpute tui                          # terminal app: chat, jobs, node, network,
                                     # settings, fleet, sandboxes (7: processes, logs)`}
        </Code>
      </Section>

      <Section h="trust" title="[ inspect trust / reputation ]">
        <P>
          Every worker, validator, buyer, and org has badges anchored to
          their DID. No opaque trust score; surface the metrics.
        </P>
        <Code>
{`c0mpute coinpay reputation inspect did:coinpay:worker:def456`}
        </Code>
        <P>Sample output:</P>
        <Code>
{`did: did:coinpay:worker:def456
  431 completed jobs
  98.7% validation success
  $500 staked
  KYC verified (optional)
  H100 attested (optional)
  No slashing events in 90 days`}
        </Code>
      </Section>

      <Section h="plugins" title="[ install third-party plugins ]">
        <Code>
{`# Install a first-party plugin by id (from the signed release archive)
c0mpute plugin install my-plugin

# Install a third-party plugin from its install.sh (not verified by c0mpute)
c0mpute plugin install --unverified https://example.com/my-plugin/install.sh

# List installed
c0mpute plugin list

# Disable / re-enable / remove
c0mpute plugin disable my-plugin
c0mpute plugin enable my-plugin
c0mpute plugin uninstall my-plugin`}
        </Code>
        <P>
          Browse what's available at{" "}
          <Link href="/plugins">/plugins</Link>.
        </P>
      </Section>

      <Section h="health" title="[ self-check ]">
        <P>
          <code>c0mpute doctor</code> walks the full stack — binary
          presence, FFmpeg, Docker, GPU drivers, disk, clock drift,
          coordinator reach, and the known-issues feed.
        </P>
        <Code>
{`c0mpute doctor                         # full report
c0mpute doctor --fix                   # auto-apply known remediations
c0mpute doctor --report                # send anonymized telemetry`}
        </Code>
      </Section>

      <Section h="bench" title="[ benchmark ]">
        <P>
          <code>c0mpute bench</code> measures the machine it runs on: recursive
          fibonacci, a dense matrix multiply and blake3 hashing, each at 1, 2,
          4, … N threads. The report is saved as <code>bench.json</code> in the
          data dir with the same <code>metadata</code> + <code>results</code>
          layout as fleetcode&apos;s runtime-benchmarks, and reduced to one
          score: 1000 means one reference core on every workload, so an
          8-vCPU cloud box lands near 7 000 and a 16-core desktop near 20 000.
        </P>
        <P>
          The worker reads the score at start and publishes it as{" "}
          <code>bench_score</code> in its capability ad, so buyers and the{" "}
          <Link href="/status">network status</Link> page see measured capacity.
          The <Link href="/benchmark/nodes">benchmark board</Link> shows CPU, cores,
          RAM and per-workload throughput for online nodes. Quick runs are for a
          sanity check and are never advertised.
        </P>
        <Code>
{`c0mpute bench                          # full run, saves + prints the table
c0mpute bench --quick                  # ~1s smoke run, not advertised
c0mpute bench --json                   # the report as JSON
c0mpute bench show                     # last saved report
c0mpute bench --threads 1,8,32         # your own thread ladder`}
        </Code>
      </Section>

      <Section h="scallion" title="[ scallion network / vpn (experimental) ]">
        <P>
          <Link href="/scallion">Scallion Network</Link> is the privacy
          routing layer: three-hop circuits with two client modes, native and
          OpenVPN Connect. It is not a VPN product and not production-ready:
          both modes report not ready. These commands only report what is
          missing; they start no tunnel, open no listener and change no routes.
        </P>
        <Code>
{`c0mpute scallion modes                         # both modes: ready or the blockers
c0mpute scallion modes --json
c0mpute scallion doctor --mode native          # one mode (default: native)
c0mpute scallion doctor --mode openvpn --json`}
        </Code>
        <P>
          Experimental and off by default: an OpenVPN entry gateway an
          operator runs on a Linux box for their own devices (stock OpenVPN
          Connect). TCP goes through three-hop circuits with DNS resolved at
          the exit, other UDP is dropped, IPv6 is blocked, and there is no
          direct fallback. The gateway sees each device&apos;s IP address. See{" "}
          <Link href="/scallion#openvpn-gateway">the gateway section</Link>.
        </P>
        <Code>
{`c0mpute scallion openvpn on                    # opt in (needs a stock openvpn 2.5+)
c0mpute scallion openvpn serve                 # foreground gateway
c0mpute scallion openvpn profile --host gw.example.org --name phone
c0mpute scallion openvpn devices               # issued profiles, revoked or not
c0mpute scallion openvpn revoke --name phone   # cut one device off (new connections)
c0mpute scallion openvpn status | stop | off`}
        </Code>
        <P>
          What works today is independent bootstrap: a node joins without an
          HTTPS check-in to c0mpute.com, and community mode dials only peers
          you choose (it never falls back to our seeds). A seed you dial still
          sees your IP address.
        </P>
        <Code>
{`C0MPUTE_BOOTSTRAP_MODE=public|community|offline   # default: public
C0MPUTE_BOOTSTRAP_PEERS='/dns4/<host>/tcp/4001/p2p/<full-peer-id>'
C0MPUTE_BOOTSTRAP_FILE=~/.config/c0mpute/scallion-peers.txt   # one multiaddr per line
C0MPUTE_BOOTSTRAP_URL=https://<host>/bootstrap.json           # opt in to a directory
C0MPUTE_BOOTSTRAP_FETCH=1                                     # the old c0mpute.com fetch`}
        </Code>
      </Section>

      <Section h="agents" title="[ ai agents / webmcp ]">
        <P>
          c0mpute.com speaks{" "}
          <a href="https://webmachinelearning.github.io/webmcp/">WebMCP</a> — a
          browser AI agent visiting the site can call its tools directly instead
          of scraping the page. Tools register on{" "}
          <code>document.modelContext</code> and are a no-op in browsers that
          don&apos;t implement the (draft) spec.
        </P>
        <P>Tools exposed on every page:</P>
        <ul className="space-y-1 pl-5 text-sm leading-6">
          <li>
            <code>c0mpute_list_plugins</code> — the plugin catalogue with install
            commands (also at <Link href="/api/plugins">/api/plugins</Link>)
          </li>
          <li>
            <code>c0mpute_network_status</code> — live workers, jobs in flight,
            24h throughput, latency (also at <code>/api/status</code>)
          </li>
          <li>
            <code>c0mpute_latest_release</code> — CLI release manifest &amp;
            per-platform artifacts
          </li>
          <li>
            <code>c0mpute_install_command</code> — install command for the CLI or
            a plugin by id
          </li>
        </ul>
        <P>Any WebMCP-capable client can enumerate them:</P>
        <Code>
{`// in a page context on c0mpute.com
const tools = await document.modelContext.getTools();
const status = await document.modelContext.callTool("c0mpute_network_status", {});`}
        </Code>
      </Section>

      <Section h="design" title="[ design proposals ]">
        <P>
          Architecture decisions live in the{" "}
          <a href="https://github.com/profullstack/c0mpute/tree/master/dips">
            <code>dips/</code>
          </a>{" "}
          directory. Highlights:
        </P>
        <ul className="space-y-1 pl-5 text-sm leading-6">
          <li>
            <a href="https://github.com/profullstack/c0mpute/blob/master/dips/0005-c0mpute-rebrand.md">
              DIP-0005
            </a>{" "}
            — c0mpute rebrand, three-CLI architecture
          </li>
          <li>
            <a href="https://github.com/profullstack/c0mpute/blob/master/dips/0006-module-model.md">
              DIP-0006
            </a>{" "}
            — module manifest + dispatch model
          </li>
          <li>
            <a href="https://github.com/profullstack/c0mpute/blob/master/dips/0007-coinpay-did-identity.md">
              DIP-0007
            </a>{" "}
            — CoinPay DID as the identity layer
          </li>
          <li>
            <a href="https://github.com/profullstack/c0mpute/blob/master/dips/0008-ui-strategy.md">
              DIP-0008
            </a>{" "}
            — CLI-first UI strategy
          </li>
          <li>
            <a href="https://github.com/profullstack/c0mpute/blob/master/dips/0010-bootstrap-seed-nodes.md">
              DIP-0010
            </a>{" "}
            — libp2p bootstrap seed nodes
          </li>
          <li>
            <a href="https://github.com/profullstack/c0mpute/blob/master/dips/0011-no-central-backend.md">
              DIP-0011
            </a>{" "}
            — no central backend
          </li>
        </ul>
      </Section>

      <Section h="experimental" title="[ experimental features ]">
        <P>
          Off unless you turn them on, run on few machines so far, and may change between releases.
        </P>
        <P>
          <b>Shared mounts</b> (v0.3.209+): one storage volume mounted on several machines, one writer and many readers. See{" "}
          <a href="#shared-mounts">one volume on several machines</a>.
        </P>
        <P>
          <b>Slab chunk store</b> (v0.3.207+). By default a node keeps each stored chunk as its own file under{" "}
          <code>shards/</code>. The slab store packs new chunks into a few large files with an index, under{" "}
          <code>slab/</code> in the same storage folder. It is still one ordinary folder: no formatting, no
          partition, no mount, no root. Delete the folder and it is gone.
        </P>
        <Code>
{`# set for the worker, then restart it
C0MPUTE_STORAGE_ENGINE=slab        # use the slab store for new chunks
C0MPUTE_SLAB_CAP_GB=200            # optional: never let slab/ grow past this
C0MPUTE_SLAB_SYNC=0                # optional: skip the syncs (faster, less safe)`}
        </Code>
        <ul className="space-y-1 pl-5 text-sm leading-6 list-disc">
          <li>Every write is synced before it counts, and a start after a crash repairs the index by itself.</li>
          <li>
            Chunks already under <code>shards/</code> stay there and are still served; nothing is moved.
          </li>
          <li>
            Once a storage folder has a <code>slab/</code> index the node keeps using it. To go back, stop the
            worker and delete <code>slab/</code>: what was in it is fetched again like any lost copy.
          </li>
          <li>
            The 20 GiB kept free and <code>c0mpute disk share</code> apply as before.
          </li>
          <li>The index is in memory: about 100 MB per TiB of 1 MiB chunks.</li>
        </ul>
        <P>
          Design:{" "}
          <a href="https://github.com/profullstack/c0mpute/blob/master/dips/0059-slab-chunk-store.md">DIP-0059</a>
          . The operator handbook has the full chapter: <Link href="/book">c0mpute.com/book</Link>.
        </P>
        <P>
          <b>Auto Earn</b> (v0.3.216+). A broker inside the worker that can sell idle hardware on outside
          marketplaces, rent from them for c0mpute buyers and resell between them, inside daily, weekly and
          monthly spending caps. It ships off and, once enabled, runs in <b>shadow mode</b>: every decision is
          recorded and nothing is sent to a marketplace. No adapter has been run against a live account yet, so
          no route can go live. Native c0mpute jobs are never brokered.
        </P>
        <Code>
{`c0mpute markets routes                      # 56 routes: 48 blocked, 8 candidates, with reasons
c0mpute markets simulate --hours 840 --daily 25 --weekly 100 --monthly 300
c0mpute markets setup --enable --enable-export --approve 'c0mpute->vast' --resource gpu:0=vast \\
  --power-usd-per-kwh 0.31 --idle-watts 60 --load-watts 320 --wear-usd-per-hour 0.01 --bandwidth-usd-per-gb 0
c0mpute worker start --auto-earn
c0mpute markets status
c0mpute markets disable --all --drain       # roll back`}
        </Code>
        <ul className="space-y-1 pl-5 text-sm leading-6 list-disc">
          <li>The budget is a hard cap checked before any purchase; a daily reset never lifts the weekly or monthly cap.</li>
          <li>The price floor comes from the power, wear and bandwidth costs given at setup.</li>
          <li>Approving a route never approves its reverse.</li>
        </ul>
        <P>
          Operator guide:{" "}
          <a href="https://github.com/profullstack/c0mpute/blob/master/docs/auto-earn.md">docs/auto-earn.md</a>.
          Design:{" "}
          <a href="https://github.com/profullstack/c0mpute/blob/master/dips/0060-auto-earn.md">DIP-0060</a>.
        </P>
      </Section>

      <p className="text-xs text-[var(--color-dim)] rule pt-6">
        → <Link href="/getting-started">getting-started</Link> ·{" "}
        <Link href="/plugins">plugins</Link> ·{" "}
        <Link href="/contact">contact</Link>
      </p>
    </div>
  );
}

function Section({
  h,
  title,
  children,
}: {
  h: string;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section id={h} className="space-y-3">
      <h2 className="text-lg accent">{title}</h2>
      <div className="pl-5 space-y-3">{children}</div>
    </section>
  );
}

function P({ children }: { children: React.ReactNode }) {
  return <p className="text-sm leading-6">{children}</p>;
}

// Code = re-export of CodeBlock from "@/components/CodeBlock" via the
// import alias above. Kept as `Code` here for diff-quietness — the page
// has many <Code>...</Code> uses.
