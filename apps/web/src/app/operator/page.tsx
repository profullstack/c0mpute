import Link from "next/link";
import { CodeBlock } from "@/components/CodeBlock";

export const metadata = {
  title: "become an operator — c0mpute",
  description:
    "Set a Linux machine or a Mac up as a c0mpute node operator in one command: storage, site hosting and, on Linux, desktop rentals, linked to your account. About five minutes.",
  alternates: { canonical: "https://c0mpute.com/operator" },
};

export default function OperatorPage() {
  return (
    <div className="max-w-3xl mx-auto px-6 py-16 space-y-10">
      <header className="space-y-2">
        <h1 className="text-2xl font-bold accent">become an operator</h1>
        <p className="comment">// one command on Linux or a Mac, about five minutes</p>
      </header>

      <section className="space-y-3 text-sm leading-7">
        <p>
          An operator runs a node on purpose: a machine set up to store data, host sites and rent out desktops, linked
          to an account so its earnings and controls are in one place. The plain{" "}
          <Link href="/#run">installer</Link> gets a node onto the network; this sets one up to work.
        </p>
        <h2 className="font-bold text-base">1. Make a one-time token</h2>
        <p>On a machine where you are signed in (<code>c0mpute login</code>):</p>
        <CodeBlock>{`$ c0mpute fleet token create --name my-machine --expires 30m --max-uses 1`}</CodeBlock>
        <h2 className="font-bold text-base">2. Run one command on the new machine</h2>
        <p>As the user the node should run as, not as root:</p>
        <CodeBlock>{`$ curl -fsSL https://c0mpute.com/operator.sh | bash -s -- --enroll c0e_...`}</CodeBlock>
        <p>
          It turns on everything the machine can do, and asks first when you run it in a terminal (answer{" "}
          <code>n</code> to pick; <code>--yes</code> skips the question). On Linux it asks for your sudo password
          once, at the start, then runs to the end and finishes with a checklist: linked, guard trusted, worker
          hosting. It is safe to run again.
        </p>
      </section>

      <section className="space-y-3 text-sm leading-7" id="mac">
        <h2 className="font-bold text-base">On a Mac</h2>
        <p>The same command, run in Terminal on the Mac while you are logged in at its screen.</p>
        <ul className="list-disc pl-5 space-y-1">
          <li>
            It asks for no password: nothing on a Mac needs root. The one exception is <code>--authorize-key</code>{" "}
            (or <code>--ssh</code>), which turns Remote Login on so you can SSH in, and asks for your sudo password
            once.
          </li>
          <li>
            The Mac stores data and hosts sites. The worker starts when you log in and keeps the Mac awake while it
            is on power; turn on automatic login if it should come back by itself after a restart.
          </li>
          <li>
            A Mac cannot rent out Linux desktops. <code>--kinds mac</code> makes it a dedicated{" "}
            <Link href="/rent/mac">rent-a-mac</Link> host instead (Apple silicon only; the Mac then runs nothing
            else).
          </li>
          <li>
            It needs Apple&apos;s command line tools. If they are missing it stops and says to run{" "}
            <code>xcode-select --install</code> first.
          </li>
        </ul>
      </section>

      <section className="space-y-3 text-sm leading-7">
        <h2 className="font-bold text-base">What it sets up on Linux</h2>
        <ul className="list-disc pl-5 space-y-1">
          <li>
            The network&apos;s standard jobs: chat inference, speech, images, music, embeddings, crawl and more.
            Each one runs only where the RAM, disk or GPU fits.
          </li>
          <li>
            VM desktops when the machine has KVM: a renter picks GNOME, KDE or Xfce and gets a VM of their own
            with root in it, inside the same guarded container as any rental.
          </li>
          <li>App backends and sandboxed commands in containers, behind the same guard as rentals.</li>
          <li>
            Sleep turned off, so closing a laptop&apos;s lid does not take the node offline (
            <code>--allow-sleep</code> keeps it).
          </li>
          <li>Docker if it is missing, and c0mpute itself, linked to your account.</li>
          <li>Storage and site hosting, sized to the free disk (change it with <code>--hosting-gib</code>).</li>
          <li>
            A large attached volume (<code>/mnt/vdb</code>, <code>/data</code>), when there is one with more room than the
            system disk: the node&apos;s directory is made on it and storage and hosting go there. See{" "}
            <Link href="/docs#disk">docs: disk</Link>.
          </li>
          <li>
            The rent role for desktops, sized to the RAM (<code>--max-rentals</code>), at your price per hour (
            <code>--rate</code>).
          </li>
          <li>
            A root guard that keeps rented boxes off your LAN, off the machine itself and off cloud metadata
            addresses, and keeps itself in step when c0mpute upgrades.
          </li>
          <li>The worker as a service that survives reboots.</li>
        </ul>
        <p className="text-xs text-[var(--color-dim)] leading-6">
          Optional: <code>--name</code>, <code>--services ai,storage,hosting</code> (exactly these),{" "}
          <code>--no-rent</code> (nothing in containers),{" "}
          <code>--tailscale-authkey</code>, <code>--authorize-key</code>. Every flag:{" "}
          <a href="https://github.com/profullstack/c0mpute/blob/master/docs/node-operator.md">docs/node-operator.md</a>.
        </p>
      </section>

      <section className="space-y-3 text-sm leading-7">
        <h2 className="font-bold text-base">What earns, and for whom</h2>
        <ul className="list-disc pl-5 space-y-1">
          <li>
            <strong>Storage, site hosting and jobs</strong> earn for any operator. Nobody approves you.
          </li>
          <li>
            <strong>Desktop rentals</strong> are sold on c0mpute&apos;s own machines for now: a rented desktop&apos;s
            password and screen pass through its host, so a host has to be one we run. The script still prepares
            your node for it and tells you at the end whether the site is taking rentals from your account.
          </li>
        </ul>
        <p>
          Know what you are agreeing to: a rented desktop is a container on your machine. The guard blocks it from
          your network, but its internet traffic leaves from that machine&apos;s connection.
        </p>
        <p className="text-xs text-[var(--color-dim)]">
          → <Link href="/providers">what running a node involves</Link> · <Link href="/dashboard/nodes">your nodes</Link>{" "}
          · <Link href="/rent/desktop">what a rented desktop is</Link>
        </p>
      </section>
    </div>
  );
}
