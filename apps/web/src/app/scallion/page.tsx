import Link from "next/link";
import { CodeBlock } from "@/components/CodeBlock";

const REPO = "https://github.com/profullstack/c0mpute";
const DOCS = `${REPO}/blob/master/docs/protocol`;
const NET = `${REPO}/blob/master/node/crates/c0mpute-net/src`;

export const metadata = {
  title: "scallion network (VPN, experimental) — c0mpute",
  description:
    "Scallion Network is c0mpute's experimental privacy routing layer: a three-hop route planner, an opt-in exit policy, layered encrypted hop frames, and two client modes (native and OpenVPN Connect), with an experimental opt-in OpenVPN entry gateway. It is not a VPN product and not production-ready: this page says exactly what is built and what is not.",
  alternates: { canonical: "https://c0mpute.com/scallion" },
};

export default function ScallionPage() {
  return (
    <div className="max-w-3xl mx-auto px-6 py-16 space-y-10">
      <header className="space-y-2">
        <h1 className="text-2xl font-bold accent">scallion network</h1>
        <p className="comment">// green routes, private roots: three-hop privacy routing with native and OpenVPN client modes</p>
      </header>

      <section className="border border-[var(--color-accent-dim)] rounded-md px-4 py-3">
        <p className="text-sm leading-6 text-[var(--color-fg)]">
          Status: experimental, not production-ready, no anonymity claim.
        </p>
        <p className="text-xs text-[var(--color-dim)] mt-1 leading-6">
          Nothing here makes you anonymous and nothing has had an independent
          security review. What exists is experimental and off by default: a
          loopback SOCKS5 client over three-hop circuits, and an opt-in
          OpenVPN entry gateway an operator can run for their own devices
          (below). The <code>c0mpute</code> binary has no native TUN client,
          and <code>c0mpute scallion doctor</code> still reports both client
          modes as not ready. We would rather say that plainly than let a page
          imply more than the code does.
        </p>
      </section>

      <section className="space-y-3 text-sm leading-7">
        <h2 className="font-semibold text-[var(--color-fg)]">[ what it is ]</h2>
        <p>
          Scallion (a green onion) is a general-purpose privacy layer for the
          c0mpute network: traffic for browsing, APIs, terminals and compute
          jobs is meant to travel through three independently operated nodes
          (an entry guard, a middle and an opt-in exit), each of which can
          open only its own layer of encryption. Running a relay needs nothing
          but the keypair your node already generates. Using the client needs
          a c0mpute account (<code>c0mpute login</code>), because bandwidth is
          billed to it (below). The relays never learn which account a circuit
          belongs to: only c0mpute.com sees how many bytes an account carried
          and over which relays, never what was in them.
        </p>
      </section>

      <section className="space-y-3 text-sm leading-7">
        <h2 className="font-semibold text-[var(--color-fg)]">[ pricing: free for normal use, pay for heavy use ]</h2>
        <table className="w-full text-left border-collapse text-xs">
          <tbody className="divide-y divide-[var(--color-rule)]">
            <Row k="free" v="10 GB a month per account, through the SOCKS5 client or an OpenVPN gateway. No card, no balance needed." />
            <Row k="heavy use" v="$0.05 per GB past that, from your compute balance (top-ups or what your own nodes earned). When the allowance is used and the balance is empty, new connections are refused until you top up; nothing ever goes out directly instead." />
            <Row k="relays earn" v="every paid GB goes to the three relays that carried it: guard 1 share, middle 1 share, exit 2 shares (exits earn double). c0mpute keeps its usual 5%. A guard or middle keeps $0.0119 a GB, an exit $0.0238. Free gigabytes pay nobody." />
            <Row k="openvpn gateway" v="devices on a gateway count against the gateway owner's account, as source openvpn." />
          </tbody>
        </table>
        <p className="text-xs text-[var(--color-dim)]">
          See it on <Link href="/dashboard/scallion">your dashboard</Link> or with <code>c0mpute scallion usage</code>. The client
          meters itself and reports about every 30 seconds; it is open source, so this is honest metering, not a proof.
        </p>
        <p>
          It is not Tor and does not claim to be. The libp2p relays every node
          runs today are for reaching peers behind NAT: a relay knows both
          ends of the connection it carries, so they are not privacy
          circuits.
        </p>
      </section>

      <section className="space-y-3 text-sm leading-7">
        <h2 className="font-semibold text-[var(--color-fg)]">[ two client modes ]</h2>
        <table className="w-full text-left border-collapse text-xs">
          <tbody className="divide-y divide-[var(--color-rule)]">
            <Row
              k="native"
              v="the c0mpute CLI and future desktop and mobile apps: a local Scallion TUN device, authenticated three-hop circuits, an opt-in exit. Not implemented yet."
            />
            <Row
              k="openvpn"
              v="stock OpenVPN Connect on phones and desktops, through an operator-opted-in OpenVPN entry gateway that sends TCP into the same three-hop circuits. Experimental gateway available (Linux hosts, off by default); not ready: no multi-host leak tests, no independent review."
            />
          </tbody>
        </table>
        <p>
          The modes are independent. Native needs no OpenVPN. OpenVPN Connect
          needs a real OpenVPN-compatible entry gateway, because a libp2p peer
          cannot accept a <code>.ovpn</code> connection directly, and no node
          becomes a gateway unless its operator opts in. Neither mode may
          fall back to a direct connection or to the other mode: if a required
          piece is missing, the client refuses to connect.
        </p>
      </section>

      <section className="space-y-3 text-sm leading-7">
        <h2 className="font-semibold text-[var(--color-fg)]">[ check it yourself ]</h2>
        <p>
          The CLI reports the real readiness of each mode. These commands
          start nothing, open no listener and change no routes.
        </p>
        <CodeBlock>{`c0mpute scallion modes                         # both modes and their blockers
c0mpute scallion modes --json
c0mpute scallion doctor --mode native          # one mode
c0mpute scallion doctor --mode openvpn --json`}</CodeBlock>
        <p>What <code>doctor --mode openvpn</code> prints (abridged):</p>
        <CodeBlock>{`Scallion openvpn: not ready
  - layered-encrypted multi-hop transport exists only as an unaudited experiment (no independent review, no multi-host tests)
  - exit policy enforcement is wired into the experimental data plane but has not been reviewed
  - DNS, IPv4/IPv6 and fail-closed leak handling are not verified
  - multi-node adversarial end-to-end tests have not passed
  - independent security review is outstanding
  - the opt-in OpenVPN entry gateway exists only as an experiment: not tested with stock clients across hosts, no leak tests, not reviewed
An experimental OpenVPN entry gateway is available (not production-ready):
  opt-in: off (the default); opt in with \`c0mpute scallion openvpn on\`
  openvpn: 2.6.12 (/usr/sbin/openvpn)
  namespace: ok (rootless user + network namespace)
Not production-ready. No anonymity claim.`}</CodeBlock>
        <p className="text-[var(--color-dim)]">
          A mode turns <code>ready</code> only when the local runtime has the
          data plane, the exits, the leak handling, the tests and the review.
          A remote node advertising the right capabilities is not enough.
        </p>
      </section>

      <section className="space-y-3 text-sm leading-7" id="openvpn-gateway">
        <h2 className="font-semibold text-[var(--color-fg)]">[ experimental openvpn gateway ]</h2>
        <p>
          For operators who want their own phone or laptop to use Scallion
          circuits through the stock OpenVPN Connect app. Off by default,
          Linux hosts only, not a VPN product and no anonymity claim.{" "}
          <strong>The gateway sees each device&apos;s IP address</strong> and
          every destination it connects to, so it protects nothing from
          whoever runs the gateway.
        </p>
        <CodeBlock>{`# on your Linux box (needs a stock openvpn 2.5+ that you installed yourself)
c0mpute scallion openvpn on                 # opt in (udp 1194; --proto tcp, --port N)
c0mpute scallion openvpn serve              # foreground; Ctrl-C to stop
c0mpute scallion openvpn profile --host gw.example.org --name phone
#   writes ./scallion-phone.ovpn (mode 0600, holds that device's private key)
c0mpute scallion openvpn status`}</CodeBlock>
        <p>
          On the device: copy the <code>.ovpn</code> privately, import it in
          OpenVPN Connect and connect. Turn on your platform&apos;s always-on
          VPN or block-without-VPN setting, because while the app is
          disconnected your OS sends traffic directly.
        </p>
        <table className="w-full text-left border-collapse text-xs">
          <tbody className="divide-y divide-[var(--color-rule)]">
            <Row
              k="isolation"
              v="the openvpn server runs in a new network namespace with no interface to the outside world. Its only way out is the gateway's userspace TCP/IP stack. The host's routes, firewall and DNS resolver are never touched. The gateway supervises the openvpn binary it finds and never installs one."
            />
            <Row
              k="TCP"
              v="every connection becomes a SOCKS5 CONNECT to the Scallion client on loopback, so it leaves through a three-hop circuit. No circuit, no connection: there is no direct fallback. Private and reserved destinations are refused."
            />
            <Row
              k="DNS"
              v="answered by the gateway, never by the host resolver: a name gets a synthetic 198.18.x.y address and connections to it go to the exit by name, so the exit resolves it. Queries to any resolver on port 53 are answered the same way."
            />
            <Row
              k="UDP, IPv6"
              v="UDP other than DNS is dropped (QUIC falls back to TCP; voice, games and NTP do not work). IPv6 is blocked on both ends (block-ipv6). Ping is dropped."
            />
            <Row
              k="devices"
              v="each device gets its own certificate from the gateway's own CA (30 days by default); the server runs no scripts and checks no passwords. openvpn revoke --name phone cuts one device off: the CA signs a revocation list and a running gateway uses it for new connections within about a second, without a restart. A session that is already connected is not dropped by it (restart the gateway for that). Each device's traffic rides circuits of its own, never shared with another device of the gateway; all devices still share the gateway's guards."
            />
          </tbody>
        </table>
        <p className="text-[var(--color-dim)]">
          Not done: tests with stock clients across independent hosts, leak
          and chaos tests and the independent security review. Revocation
          and per-device circuits are tested in process only, not against a
          real OpenVPN server and client. Until those exist{" "}
          <code>doctor --mode openvpn</code> says not ready. Details:{" "}
          <a href={`${DOCS}/scallion-openvpn-gateway.md`}>scallion-openvpn-gateway</a>.
        </p>
      </section>

      <section className="space-y-3 text-sm leading-7">
        <h2 className="font-semibold text-[var(--color-fg)]">[ what is built ]</h2>
        <table className="w-full text-left border-collapse text-xs">
          <tbody className="divide-y divide-[var(--color-rule)]">
            <Row
              k="route planner"
              v="ranks three-hop paths from measured link RTT, loss and bandwidth (never self-reported speed); requires a pinned guard, three distinct peers, operators and ASNs, and an exit that opted in; samples among near-fastest paths so one path does not absorb all traffic. Unit-tested route decisions, not wired to live connections."
            />
            <Row
              k="sticky sessions"
              v="an established session keeps its circuit; only new streams move after a lease expires, so SSH, HQTerm, inference streams and WebSockets are not broken by rotation."
            />
            <Row
              k="exit policy"
              v="deny by default. An exit operator opts in with an allowlist of TCP ports; a destination is refused if any DNS answer is private, loopback, link-local or otherwise special, and the approved address is pinned so a second lookup cannot rebind it. Not used by a live exit yet."
            />
            <Row
              k="encrypted hop frames"
              v="the first primitive: three nested layers (guard, middle, exit), each with its own AES-256-GCM key from X25519 and HKDF-SHA256, with replay rejection. It has no relay authentication or forward secrecy; the circuit handshake below replaces it for key agreement."
            />
            <Row
              k="circuit handshake"
              v="relays publish a descriptor signed by their node identity (Noise key, roles, exit ports, expiry); the client builds a circuit hop by hop with Noise NK, so each relay is authenticated, the client stays anonymous to it and keys are forward secret; each hop learns only its neighbours; replayed, reordered and tampered cells are handled. Tested on a simulated three-relay network; not wired to real connections and not reviewed."
            />
            <Row
              k="OpenVPN profiles"
              v="c0mpute scallion openvpn profile writes a .ovpn for your own gateway: pinned CA, server certificate name and EKU checks, a per-device certificate, full tunnel with IPv6 blocked and DNS pointed at the gateway, no directive injection, and a comment block that says the gateway sees the device's IP."
            />
            <Row
              k="independent bootstrap"
              v="live. A node starts without an HTTPS check-in to c0mpute.com and can dial only peers you choose."
            />
          </tbody>
        </table>
      </section>

      <section className="space-y-3 text-sm leading-7">
        <h2 className="font-semibold text-[var(--color-fg)]">[ join without our seeds ]</h2>
        <p>
          The one part you can use today. By default a node dials the public
          libp2p seeds compiled into the binary. Community mode dials only
          the peers you supply and never falls back to ours.
        </p>
        <CodeBlock>{`# only independently operated peers
export C0MPUTE_BOOTSTRAP_MODE=community
export C0MPUTE_BOOTSTRAP_PEERS='/dns4/<host>/tcp/4001/p2p/<full-peer-id>'
c0mpute worker start

# or one full multiaddr per line in a file
export C0MPUTE_BOOTSTRAP_FILE="$HOME/.config/c0mpute/scallion-peers.txt"

# no configured WAN peers at all (LAN discovery only)
C0MPUTE_BOOTSTRAP_MODE=offline c0mpute worker start`}</CodeBlock>
        <p className="text-[var(--color-dim)]">
          A seed you dial directly still sees your IP address. Community mode
          avoids our seeds; it does not hide you from the ones you pick.
        </p>
      </section>

      <section className="space-y-3 text-sm leading-7">
        <h2 className="font-semibold text-[var(--color-fg)]">[ what has to happen first ]</h2>
        <ol className="list-decimal pl-5 space-y-1">
          <li>The circuit handshake reviewed against the threat model, with rekeying, rate limits and timeouts added.</li>
          <li>Circuits carried over real peer streams through three independent nodes, with a stream layer and per-circuit limits.</li>
          <li>The exit role: operator consent, destination policy, quotas and abuse controls, connected to the data plane.</li>
          <li>The native TUN client, with routes, DNS and IPv6 handled per platform and a fail-closed kill switch.</li>
          <li>The opt-in OpenVPN gateway tested end to end with stock OpenVPN Connect on phones and desktops across independent hosts (the experimental gateway exists; these tests do not yet).</li>
          <li>Multi-node tests under forced node and exit failures, with DNS and IP leak checks.</li>
          <li>An independent security review before any anonymity claim or public use.</li>
        </ol>
        <p>
          Exits are a separate, explicit role. Running a c0mpute compute
          worker never turns your machine into an internet exit.
        </p>
      </section>

      <section className="space-y-3 text-sm leading-7">
        <h2 className="font-semibold text-[var(--color-fg)]">[ limits that will not change ]</h2>
        <p>
          A guard always sees your IP address and an exit always sees the
          destination, plus the content if the application does not use TLS.
          Someone watching both ends can correlate timing and volume. No
          account and no KYC to join is not the same as anonymous.
        </p>
        <p>
          Scallion must not be used to get around sanctions, export controls
          or identity checks a regulated service requires. Joining a
          permissionless network does not grant permission to use any
          specific service on it.
        </p>
      </section>

      <section className="space-y-2 rule pt-8 text-sm leading-7">
        <h2 className="font-semibold text-[var(--color-fg)]">[ specification ]</h2>
        <ul className="space-y-1 text-xs">
          <li>→ <a href={`${DOCS}/scallion-network.md`}>scallion-network</a>: architecture, path scoring, session continuity, roadmap</li>
          <li>→ <a href={`${DOCS}/scallion-threat-model.md`}>scallion-threat-model</a>: goals, non-goals, adversaries and known weaknesses (draft v0.1)</li>
          <li>→ <a href={`${DOCS}/scallion-handshake.md`}>scallion-handshake</a>: signed relay descriptors, the per-hop handshake, wire formats</li>
          <li>→ <a href={`${DOCS}/scallion-clients.md`}>scallion-clients</a>: native and OpenVPN client modes, profile rules, release gates</li>
          <li>→ <a href={`${DOCS}/scallion-openvpn-gateway.md`}>scallion-openvpn-gateway</a>: the experimental OpenVPN entry gateway, DNS, UDP, IPv6, leaks and the kill switch</li>
          <li>→ <a href={`${DOCS}/scallion-exit-policy.md`}>scallion-exit-policy</a>: the deny-by-default exit admission contract</li>
          <li>→ <a href={`${DOCS}/scallion-frames.md`}>scallion-frames</a>: hop frame format, threat model and stated limitations</li>
          <li>→ <a href={`${DOCS}/scallion-bootstrap.md`}>scallion-bootstrap</a>: bootstrap modes and every environment variable</li>
        </ul>
        <p className="text-xs text-[var(--color-dim)] pt-2">
          The code is the <code>scallion*</code> modules of{" "}
          <a href={`${NET}/scallion.rs`}>
            <code>c0mpute-net</code>
          </a>
          . Test it with <code>cargo test -p c0mpute-net scallion</code>.
        </p>
        <p className="text-xs text-[var(--color-dim)]">
          → <Link href="/protocol">protocol</Link> ·{" "}
          <Link href="/docs#scallion">docs</Link> ·{" "}
          <Link href="/providers">run a node</Link>
        </p>
      </section>
    </div>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <tr>
      <td className="py-2 pr-6 align-top accent whitespace-nowrap">{k}</td>
      <td className="py-2 text-[var(--color-dim)] leading-6">{v}</td>
    </tr>
  );
}
