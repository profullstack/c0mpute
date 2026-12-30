// plugins/nixamp/install.sh, run on a made-up machine: nixamp, systemctl and
// ffmpeg are stubs that record what they were asked, so nothing here can start
// a server or touch this machine's own services.

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "../../../../plugins/nixamp/install.sh");

function machine(opts: { os?: string; daemon?: boolean; noSystemd?: boolean; node?: "none" | "old" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "nixamp-plugin-"));
  const bin = join(dir, "stubs");
  const home = join(dir, "home");
  const log = join(dir, "log");
  mkdirSync(bin);
  mkdirSync(home);
  writeFileSync(log, "");
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub("uname", `[ "$1" = -m ] && echo x86_64 || echo ${opts.os ?? "Linux"}`);
  stub("id", "echo 1000");
  stub("hostname", "echo studio.example.com");
  stub("systemctl", opts.noSystemd ? "exit 1" : "exit 0");
  stub("nixamp", `case "$*" in --version) echo 0.82.1 ;; "daemon status") ${opts.daemon ? 'echo "nixamp daemon running (pid 7)"' : 'echo "no daemon"'} ;; esac`);
  stub("ffmpeg", "exit 0");
  stub("ffprobe", "exit 0");
  // node: \`node -e <check>\` exits 0 when it is new enough.
  stub("node", opts.node ? "exit 1" : "exit 0");
  // The only download there may be is Node.js: a tarball whose node passes, and its checksum
  // (a wrong one with BAD_SUM set).
  stub(
    "curl",
    `while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; https://*) url="$1" ;; esac; shift; done
case "$url" in
  https://nodejs.org/dist/v*/node-v*-linux-*.tar.gz)
    n="$(basename "$url" .tar.gz)"; d="$(mktemp -d)"; mkdir -p "$d/$n/bin"
    printf '#!/bin/sh\\nexit 0\\n' > "$d/$n/bin/node"; chmod +x "$d/$n/bin/node"
    tar -czf "$out" -C "$d" "$n"; cp "$out" "${dir}/tarball"; echo "$n.tar.gz" > "${dir}/tarname" ;;
  https://nodejs.org/dist/v*/SHASUMS256.txt)
    sum="$(sha256sum "${dir}/tarball" | cut -d' ' -f1)"; [ -z "$BAD_SUM" ] || sum="$(echo x | sha256sum | cut -d' ' -f1)"
    echo "$sum  $(cat "${dir}/tarname")" > "$out" ;;
  *) echo "unexpected download $url" >&2; exit 1 ;;
esac`,
  );
  const units = join(home, ".config/systemd/user");
  return {
    home,
    units,
    signIn() {
      mkdirSync(join(home, ".local/state/nixamp"), { recursive: true });
      writeFileSync(join(home, ".local/state/nixamp/session.json"), "{}");
    },
    install(env: Record<string, string> = {}) {
      writeFileSync(log, "");
      const p = Bun.spawnSync(["sh", SCRIPT], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, ...env } });
      return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString(), log: readFileSync(log, "utf8") };
    },
  };
}

describe("the nixamp plugin", () => {
  test("before a sign-in: the service is ready and nothing is started", () => {
    const m = machine();
    const r = m.install();
    expect(r.code).toBe(0);
    const unit = readFileSync(join(m.units, "nixamp.service"), "utf8");
    expect(unit).toContain(`ConditionPathExists=${m.home}/.local/state/nixamp/session.json`);
    expect(unit).toMatch(/^ExecStart=\S+\/nixamp serve \S+\/Music --name studio --host 0\.0\.0\.0 --announce --publish$/m);
    expect(readFileSync(join(m.units, "nixamp-signin.path"), "utf8")).toContain(`PathChanged=${m.home}/.local/state/nixamp/session.json`);
    expect(r.log).toContain("systemctl --user enable --now nixamp-signin.path");
    expect(r.log).not.toMatch(/systemctl --user (re)?start/);
    expect(r.out).toContain("nixamp login --device");
  });

  test("signed in already: it starts, and running the plugin again is safe", () => {
    const m = machine();
    m.signIn();
    for (let i = 0; i < 2; i++) {
      const r = m.install();
      expect(r.code).toBe(0);
      expect(r.log).toContain("systemctl --user restart nixamp.service");
      expect(r.out).toContain("nixamp runs as a service on this node");
    }
  });

  test("a nixamp the operator already runs is left alone, as a daemon or as their own unit", () => {
    const daemon = machine({ daemon: true });
    expect(daemon.install().out).toContain("already running on this machine; left as it is");
    expect(existsSync(join(daemon.units, "nixamp.service"))).toBe(false);

    const own = machine();
    mkdirSync(own.units, { recursive: true });
    writeFileSync(join(own.units, "nixamp.service"), "[Service]\nExecStart=/mine\n");
    const r = own.install();
    expect(r.code).toBe(0);
    expect(readFileSync(join(own.units, "nixamp.service"), "utf8")).toBe("[Service]\nExecStart=/mine\n");
    expect(r.log).not.toContain("systemctl --user enable");
  });

  test("the switches: unlisted, another name and folder, no service at all", () => {
    const n = machine();
    n.install({ NIXAMP_NODE_PUBLISH: "0", NIXAMP_NODE_NAME: 'my box"; rm' });
    const unit = readFileSync(join(n.units, "nixamp.service"), "utf8");
    expect(unit).toContain("--name my-box---rm --host");
    expect(unit).not.toContain("--publish");
    const bad = machine().install({ NIXAMP_NODE_LIBRARY: "/tmp/a b" });
    expect(bad.code).toBe(1);
    const off = machine();
    expect(off.install({ NIXAMP_NODE_SERVICE: "0" }).code).toBe(0);
    expect(existsSync(join(off.units, "nixamp.service"))).toBe(false);
  });

  test("no Node.js that will do: its own checked copy, on the service's PATH, fetched once", () => {
    const m = machine({ node: "none" });
    const r = m.install();
    expect(r.code).toBe(0);
    expect(existsSync(join(m.home, ".local/share/nixamp-node/bin/node"))).toBe(true);
    expect(readFileSync(join(m.units, "nixamp.service"), "utf8")).toContain(`Environment=PATH=${m.home}/.local/share/nixamp-node/bin:`.replace("PATH=", "PATH=" + `${m.home}/.local/bin:`));
    expect(m.install().log).not.toContain("curl");
    // A download that does not match its checksum is not installed, and no service points at it.
    const bad = machine({ node: "old" });
    const refused = bad.install({ BAD_SUM: "1" });
    expect(refused.code).toBe(1);
    expect(existsSync(join(bad.home, ".local/share/nixamp-node"))).toBe(false);
    expect(existsSync(join(bad.units, "nixamp.service"))).toBe(false);
    // With a good one here, nothing is downloaded.
    expect(machine().install().log).not.toContain("curl");
  });

  test("no systemd session, or a Mac: the CLI only, and that is not a failure", () => {
    for (const m of [machine({ noSystemd: true }), machine({ os: "Darwin" })]) {
      const r = m.install();
      expect(r.code).toBe(0);
      expect(existsSync(join(m.units, "nixamp.service"))).toBe(false);
      expect(r.out).toContain("Nothing was started");
    }
  });
});
