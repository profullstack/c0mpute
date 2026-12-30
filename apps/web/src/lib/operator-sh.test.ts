// bin/c0mpute-node-operator.sh (served at /operator.sh), run from start to end
// on a made-up Linux machine and a made-up Mac. Every system command it calls
// (sudo, systemctl, launchctl, curl, the c0mpute binary it installs) is a stub
// that records what it was asked to do, so the whole flow runs here without
// root, Docker or a network, and a change that breaks either platform fails CI.

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "../../../../bin/c0mpute-node-operator.sh");

/** The c0mpute binary the fake installer puts in place: answers what the script asks, logs the rest. */
const FAKE_C0MPUTE = `#!/bin/sh
echo "c0mpute $*\${NIXAMP_NODE_NAME:+ name=$NIXAMP_NODE_NAME}" >> "$STUB_LOG"
case "$*" in
  "plugin install nixamp") exit "\${FAKE_NIXAMP_EXIT:-0}" ;;
  --version) echo "c0mpute 9.9.9" ;;
  "node status") printf 'node 12D3KooWTestPeer\\nlinked to account u_test\\n' ;;
  "status --json") echo '{"roles":["storage","gateway","verifier","tts","stt","crawl","hosting","embed","inference","mailbox"],"roles_source":"default"}' ;;
  "apps guard status") echo "ok: guard attested" ;;
  "disk volume show --json") [ -z "$FAKE_VOLUME" ] || echo "$FAKE_VOLUME" ;;
  "rent host enable mac") echo "this Mac now offers rent-a-mac" ;;
  "rent host status") echo 'ready to lease: Mac16,10, base VM "c0mpute-base"' ;;
esac
exit 0
`;

const STUBS: Record<string, string> = {
  uname: `#!/bin/sh
case "$1" in -m) [ "$FAKE_OS" = Darwin ] && echo arm64 || echo x86_64 ;; *) echo "$FAKE_OS" ;; esac
`,
  // sudo: never root here. `tee <file>` lands under $FAKE_ROOT so the units can be read back.
  sudo: `#!/bin/sh
echo "sudo $*" >> "$STUB_LOG"
[ "$1" = "-v" ] && exit 0
[ "$1" = "-n" ] && exit 0
[ "$1 $2 $3" = "launchctl print system/com.openssh.sshd" ] && exit 1
while [ $# -gt 0 ]; do case "$1" in *=*) shift ;; *) break ;; esac; done
if [ "$1" = tee ]; then mkdir -p "$(dirname "$FAKE_ROOT$2")"; cat > "$FAKE_ROOT$2"; fi
exit 0
`,
  systemctl: `#!/bin/sh
echo "systemctl $*" >> "$STUB_LOG"
case "$*" in "cat c0mpute-worker.service"|"--user cat c0mpute-worker.service") exit 1 ;; esac
exit 0
`,
  // A real journal goes on long after the line the script looks for. Under \`set -o pipefail\`,
  // \`journalctl | grep -q\` then fails exactly when the line is there: grep leaves at the first
  // match and journalctl dies of SIGPIPE (141). That printed "rentals NOT hosting yet" on a
  // machine that was hosting (2026-12-07), so the stub writes a long tail after the line.
  journalctl: `#!/bin/sh
echo "rent: hosting shells, desktops and browser sessions for c0mpute.com kinds=[Desktop]"
yes "worker: some later line of an ordinary busy journal" | head -n 60000
`,
  launchctl: `#!/bin/sh
echo "launchctl $*" >> "$STUB_LOG"
[ "$1" = print ] && echo "	state = running"
exit 0
`,
  ipconfig: `#!/bin/sh
echo 192.168.1.50
`,
  loginctl: `#!/bin/sh
exit 0
`,
  docker: `#!/bin/sh
exit 0
`,
  "xcode-select": `#!/bin/sh
exit 0
`,
  // hw.memsize on the made-up Mac; on Linux, whether AppArmor restricts user namespaces.
  sysctl: `#!/bin/sh
case "$*" in *apparmor_restrict_unprivileged_userns*) echo "\${FAKE_USERNS:-0}" ;; *) echo 17179869184 ;; esac
`,
  // The installer the script downloads: puts the fake c0mpute where the real one goes.
  curl: `#!/bin/sh
echo "curl $*" >> "$STUB_LOG"
out=""; while [ $# -gt 0 ]; do [ "$1" = "-o" ] && out="$2"; shift; done
[ -n "$out" ] || exit 0
cat > "$out" <<'EOS'
echo "installer $*" >> "$STUB_LOG"
mkdir -p "$HOME/.c0mpute/bin"
cp "$FAKE_C0MPUTE" "$HOME/.c0mpute/bin/c0mpute"
chmod +x "$HOME/.c0mpute/bin/c0mpute"
EOS
`,
};

function run(os: "Linux" | "Darwin", args: string[], opts: { stdinScript?: boolean; volume?: string; userns?: "0" | "1"; nixampFails?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "operator-sh-"));
  const bin = join(dir, "stubs");
  const home = join(dir, "home");
  mkdirSync(bin);
  mkdirSync(home);
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  if (os === "Darwin") {
    // macOS df: `df -g <dir>` prints 1G blocks with the free space in column 4.
    writeFileSync(join(bin, "df"), `#!/bin/sh\nprintf 'Filesystem 1G-blocks Used Available Capacity Mounted\\n/dev/disk3s5 460 100 360 22%% /\\n'\n`);
    chmodSync(join(bin, "df"), 0o755);
  }
  const fake = join(dir, "c0mpute");
  writeFileSync(fake, FAKE_C0MPUTE);
  const log = join(dir, "log");
  writeFileSync(log, "");
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: home,
    FAKE_OS: os,
    FAKE_ROOT: join(dir, "root"),
    FAKE_C0MPUTE: fake,
    STUB_LOG: log,
    C0MPUTE_URL: "https://c0mpute.test",
    // No wait before the "is the site taking rentals from this account" check.
    C0MPUTE_OPERATOR_SETTLE: "0",
    // What `c0mpute disk volume show --json` answers ("" = nothing, as an older binary would).
    FAKE_VOLUME: opts.volume ?? "",
    // kernel.apparmor_restrict_unprivileged_userns, as the sysctl stub answers it.
    FAKE_USERNS: opts.userns ?? "0",
    FAKE_NIXAMP_EXIT: opts.nixampFails ? "1" : "0",
  };
  const p = opts.stdinScript
    ? Bun.spawnSync(["bash", "-s", "--", ...args], { env, stdin: readFileSync(SCRIPT) })
    : Bun.spawnSync(["bash", SCRIPT, ...args], { env });
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString(), log: readFileSync(log, "utf8"), home, root: env.FAKE_ROOT };
}

describe("operator.sh on Linux", () => {
  test("one run: sudo once, c0mpute linked, roles written, guard and its upgrade sync installed, worker restarted, checks pass", () => {
    const r = run("Linux", ["--enroll", "c0e_test", "--name", "box.example.com", "--rate", "0.06", "--max-rentals", "2", "--hosting-gib", "50"]);
    expect(r.out).toContain("done: this node is set up as box.example.com");
    expect(r.code).toBe(0);
    expect(r.log).toContain("sudo -v");
    expect(r.log).toContain("installer --no-tui --no-devvm --enroll c0e_test --name box.example.com");
    const cfg = readFileSync(join(r.home, ".config/c0mpute/config.toml"), "utf8");
    // The node's own default roles are kept (not narrowed to the few this script adds), then rent, apps and exec.
    expect(cfg).toContain('roles = ["storage", "gateway", "verifier", "tts", "stt", "crawl", "hosting", "embed", "inference", "mailbox", "rent", "apps", "exec"]');
    expect(cfg).toContain('kinds = ["desktop"]');
    expect(r.out).toMatch(/services  ai storage hosting rent (vm )?apps exec radio/);
    // A node that sleeps is offline: suspend is masked, and the undo is printed.
    expect(r.log).toContain("sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target");
    expect(r.out).toContain("undo: sudo systemctl unmask sleep.target");
    expect(cfg).toContain("max_rentals = 2");
    expect(cfg).toContain("desktop_usd_per_hour = 0.06");
    expect(cfg).toContain(`max_bytes = ${50 * 1024 ** 3}`);
    expect(cfg).toContain(`root = "${r.home}/.local/share/c0mpute"`);
    // Storage is capped at the same size as hosting: uncapped, it takes data until the disk is full.
    expect(cfg).toContain(`cap_bytes = ${50 * 1024 ** 3}`);
    // The root-owned guard copy, and the unit that re-copies it when c0mpute upgrades itself.
    expect(r.log).toContain(`install -m 0755 -o root -g root ${r.home}/.c0mpute/bin/c0mpute /usr/local/libexec/c0mpute-guard/c0mpute`);
    const sync = readFileSync(join(r.root, "etc/systemd/system/c0mpute-guard-sync.path"), "utf8");
    expect(sync).toContain(`PathChanged=${r.home}/.c0mpute/bin/c0mpute`);
    expect(readFileSync(join(r.root, "etc/systemd/system/c0mpute-apps-guard.service"), "utf8")).toContain("apps guard install");
    expect(r.log).toContain("systemctl --user restart c0mpute-worker.service");
    expect(r.out).toContain("guard     trusted by the worker");
    expect(r.out).toContain("rentals   hosting (desktop, up to 2 at once)");
    // A backup of the config was written beside it.
    expect(readdirSync(join(r.home, ".config/c0mpute")).some((f) => f.startsWith("config.toml.bak-operator-"))).toBe(true);
  });

  test("it is safe to run again: roles and tables are not doubled, a changed kind replaces the old one", () => {
    const first = run("Linux", ["--enroll", "c0e_test"]);
    expect(first.code).toBe(0);
    const cfgPath = join(first.home, ".config/c0mpute/config.toml");
    const before = readFileSync(cfgPath, "utf8");
    expect(before.match(/^\[rent\]/gm)!.length).toBe(1);
    // The worker writes its lists over several lines: they are replaced whole (farley, 2026-12-25).
    writeFileSync(cfgPath, before.replace('kinds = ["desktop"]', 'kinds = [\n    "shell",\n    "browser",\n]'));
    // Same home, second run, now with shells too.
    const p = Bun.spawnSync(["bash", SCRIPT, "--kinds", "desktop,shell"], {
      env: { PATH: `${join(first.home, "../stubs")}:/usr/bin:/bin`, HOME: first.home, FAKE_OS: "Linux", C0MPUTE_OPERATOR_SETTLE: "0", FAKE_ROOT: first.root, FAKE_C0MPUTE: join(first.home, "../c0mpute"), STUB_LOG: join(first.home, "../log"), C0MPUTE_URL: "https://c0mpute.test" },
    });
    expect(p.exitCode).toBe(0);
    const after = readFileSync(cfgPath, "utf8");
    expect(after.match(/^\[rent\]/gm)!.length).toBe(1);
    expect(after.match(/^\[storage\]/gm)!.length).toBe(1);
    expect(after.match(/^roles = /gm)!.length).toBe(1);
    expect(after).toContain('kinds = ["desktop", "shell"]');
    expect(after).not.toContain('"browser",');
    expect(() => Bun.TOML.parse(after)).not.toThrow();
  });

  test("--desktops: the VM desktops go in the config; unknown ones and a Mac are refused", () => {
    // /dev/kvm is not on every CI runner: only the refusals are checked where it is missing.
    const bad = run("Linux", ["--enroll", "c0e_test", "--desktops", "kde,windows"]);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("--desktops: a comma list of xfce, kde, gnome");
    expect(run("Darwin", ["--enroll", "c0e_test", "--desktops", "kde"]).out).toContain("VM desktops need a Linux host with KVM");
    expect(run("Linux", ["--enroll", "c0e_test", "--no-rent", "--desktops", "kde"]).out).toContain("--desktops needs renting on");
    if (existsSync("/dev/kvm")) {
      const r = run("Linux", ["--enroll", "c0e_test", "--desktops", "kde,gnome"]);
      expect(r.code).toBe(0);
      expect(readFileSync(join(r.home, ".config/c0mpute/config.toml"), "utf8")).toContain('desktops = ["kde", "gnome"]');
      expect(r.out).toContain("VM desktops (kde,gnome)");
    }
  });

  test("a node set up by hand with only storage, hosting and rent gets the standard jobs when everything is on", () => {
    const first = run("Linux", ["--enroll", "c0e_test", "--services", "storage,hosting,rent"]);
    expect(first.code).toBe(0);
    const cfgPath = join(first.home, ".config/c0mpute/config.toml");
    // What a hand-made config looks like: a roles list with none of the standard jobs.
    writeFileSync(cfgPath, readFileSync(cfgPath, "utf8").replace(/^roles = .*$/m, 'roles = [\n    "storage",\n    "hosting",\n    "rent",\n]'));
    const p = Bun.spawnSync(["bash", SCRIPT, "--yes"], {
      env: { PATH: `${join(first.home, "../stubs")}:/usr/bin:/bin`, HOME: first.home, FAKE_OS: "Linux", FAKE_ROOT: first.root, FAKE_C0MPUTE: join(first.home, "../c0mpute"), STUB_LOG: join(first.home, "../log"), C0MPUTE_URL: "https://c0mpute.test" },
    });
    expect(p.exitCode).toBe(0);
    const after = readFileSync(cfgPath, "utf8");
    expect(after.match(/^roles = /gm)!.length).toBe(1);
    for (const r of ["storage", "hosting", "rent", "inference", "tts", "stt", "crawl", "embed", "mailbox", "gateway", "verifier", "apps", "exec"]) expect(after).toContain(`"${r}"`);
    // And a second run changes nothing more.
    const again = Bun.spawnSync(["bash", SCRIPT, "--yes"], {
      env: { PATH: `${join(first.home, "../stubs")}:/usr/bin:/bin`, HOME: first.home, FAKE_OS: "Linux", FAKE_ROOT: first.root, FAKE_C0MPUTE: join(first.home, "../c0mpute"), STUB_LOG: join(first.home, "../log"), C0MPUTE_URL: "https://c0mpute.test" },
    });
    expect(again.exitCode).toBe(0);
    expect(readFileSync(cfgPath, "utf8").match(/^roles = .*$/m)![0]).toBe(after.match(/^roles = .*$/m)![0]);
  }, 30_000);

  test("a large attached volume gets the node's directory, made with sudo and owned by the user; none, held data or a choice already made does nothing", () => {
    const vol = (over: object) => JSON.stringify({ automatic: true, choice: null, data_dir_holds_data: false, best: { mount: "/mnt/vdb", free_bytes: 3e12 }, next_worker_start: "the next worker start moves storage to /mnt/vdb/c0mpute", ...over });
    const r = run("Linux", ["--enroll", "c0e_test", "--yes"], { volume: vol({}) });
    expect(r.code).toBe(0);
    expect(r.log).toMatch(/sudo install -d -o \S+ -g \S+ -m 0750 \/mnt\/vdb\/c0mpute\n/);
    expect(r.out).toContain("storage goes to /mnt/vdb/c0mpute when the worker starts");
    for (const volume of ["", vol({ best: null }), vol({ data_dir_holds_data: true }), vol({ choice: { root: "/data/c0mpute" } }), vol({ automatic: false }), vol({ next_worker_start: "nothing by itself: /mnt/vdb/c0mpute already holds data this node did not put there" }), "not json"]) {
      const none = run("Linux", ["--enroll", "c0e_test", "--yes"], { volume });
      expect(none.code).toBe(0);
      expect(none.log).not.toContain("-m 0750");
      expect(none.out).not.toContain("attached volume");
    }
    // A Mac's external volumes are the user's already: no sudo there.
    expect(run("Darwin", ["--enroll", "c0e_test", "--yes"], { volume: vol({ best: { mount: "/Volumes/Archive" } }) }).log).not.toContain("Archive");
  });

  test("a storage table with no cap gets one; a cap that is already set is left alone", () => {
    const first = run("Linux", ["--enroll", "c0e_test", "--services", "storage,hosting", "--hosting-gib", "20"]);
    const cfgPath = join(first.home, ".config/c0mpute/config.toml");
    const env = { PATH: `${join(first.home, "../stubs")}:/usr/bin:/bin`, HOME: first.home, FAKE_OS: "Linux", FAKE_ROOT: first.root, FAKE_C0MPUTE: join(first.home, "../c0mpute"), STUB_LOG: join(first.home, "../log"), C0MPUTE_URL: "https://c0mpute.test" };
    // An older config: storage on, no cap.
    writeFileSync(cfgPath, readFileSync(cfgPath, "utf8").replace(/^cap_bytes = .*\n/m, ""));
    expect(readFileSync(cfgPath, "utf8")).not.toContain("cap_bytes");
    expect(Bun.spawnSync(["bash", SCRIPT, "--services", "storage,hosting", "--hosting-gib", "30"], { env }).exitCode).toBe(0);
    expect(readFileSync(cfgPath, "utf8")).toContain(`cap_bytes = ${30 * 1024 ** 3}`);
    // Run again with another size: the cap you have is yours.
    expect(Bun.spawnSync(["bash", SCRIPT, "--services", "storage,hosting", "--hosting-gib", "90"], { env }).exitCode).toBe(0);
    const after = readFileSync(cfgPath, "utf8");
    expect(after).toContain(`cap_bytes = ${30 * 1024 ** 3}`);
    expect(after.match(/^cap_bytes/gm)!.length).toBe(1);
  }, 30_000);

  test("by default no size is written: the node shares everything but 20 GiB", () => {
    const r = run("Linux", ["--enroll", "c0e_test", "--services", "storage,hosting"]);
    expect(r.code).toBe(0);
    const cfg = readFileSync(join(r.home, ".config/c0mpute/config.toml"), "utf8");
    expect(cfg).toMatch(/^\[storage\]$/m);
    expect(cfg).toMatch(/^\[hosting\]$/m);
    expect(cfg).not.toContain("cap_bytes");
    expect(cfg).not.toContain("max_bytes");
    expect(cfg).not.toContain("share_bytes");
  }, 30_000);

  test("--disk-gib writes one allotment (the worker fits storage and hosting in it), and a second run replaces it", () => {
    const first = run("Linux", ["--enroll", "c0e_test", "--services", "storage,hosting", "--disk-gib", "500"]);
    expect(first.code).toBe(0);
    const cfgPath = join(first.home, ".config/c0mpute/config.toml");
    const cfg = readFileSync(cfgPath, "utf8");
    expect(cfg).toMatch(/^\[disk\]$/m);
    expect(cfg).toContain(`share_bytes = ${500 * 1024 ** 3}`);
    expect(cfg).not.toContain("cap_bytes");
    expect(first.out).toContain("sharing at most 500 GiB");
    const env = { PATH: `${join(first.home, "../stubs")}:/usr/bin:/bin`, HOME: first.home, FAKE_OS: "Linux", FAKE_ROOT: first.root, FAKE_C0MPUTE: join(first.home, "../c0mpute"), STUB_LOG: join(first.home, "../log"), C0MPUTE_URL: "https://c0mpute.test" };
    expect(Bun.spawnSync(["bash", SCRIPT, "--services", "storage,hosting", "--disk-gib", "200"], { env }).exitCode).toBe(0);
    const after = readFileSync(cfgPath, "utf8");
    expect(after).toContain(`share_bytes = ${200 * 1024 ** 3}`);
    expect(after.match(/^share_bytes/gm)!.length).toBe(1);
    expect(after.match(/^\[disk\]$/gm)!.length).toBe(1);
    // Not a number, or under 1 GiB: refused before anything is installed.
    expect(Bun.spawnSync(["bash", SCRIPT, "--disk-gib", "lots"], { env }).exitCode).not.toBe(0);
    expect(Bun.spawnSync(["bash", SCRIPT, "--disk-gib", "0"], { env }).exitCode).not.toBe(0);
  }, 30_000);

  test("--services picks exactly those: storage and hosting alone drops the standard jobs and needs no Docker or guard", () => {
    const r = run("Linux", ["--enroll", "c0e_test", "--services", "storage,hosting"]);
    expect(r.code).toBe(0);
    const cfg = readFileSync(join(r.home, ".config/c0mpute/config.toml"), "utf8");
    expect(cfg).toContain('roles = ["storage", "gateway", "verifier", "crawl", "hosting", "mailbox"]');
    expect(cfg).not.toContain("[rent]");
    expect(r.log).not.toContain("c0mpute-guard");
    expect(r.log).not.toContain("usermod");
    expect(r.out).toContain("services  storage hosting");
  });

  test("--services apps: Docker and the guard for app backends, with no rentals", () => {
    const r = run("Linux", ["--enroll", "c0e_test", "--services", "ai,apps"]);
    expect(r.code).toBe(0);
    const cfg = readFileSync(join(r.home, ".config/c0mpute/config.toml"), "utf8");
    expect(cfg).toContain('"inference"');
    expect(cfg).toContain('"apps"');
    expect(cfg).not.toContain('"rent"');
    expect(cfg).not.toContain('"storage"');
    expect(cfg).not.toContain("[storage]");
    expect(r.log).toContain("c0mpute-guard");
    expect(r.out).not.toContain("rentals   hosting");
  });

  test("an unknown service, or one this machine cannot do, is refused before anything is installed", () => {
    const bad = run("Linux", ["--enroll", "c0e_test", "--services", "storage,mining"]);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("--services: a comma list of ai, storage, hosting, rent, vm, apps, exec");
    const mac = run("Darwin", ["--enroll", "c0e_test", "--services", "rent"]);
    expect(mac.code).toBe(1);
    expect(mac.out).toContain("this machine cannot do rent");
    expect(mac.log).not.toContain("installer");
  });

  test("nixamp: on every node by default, named after it, and never a reason for the setup to fail", () => {
    const r = run("Linux", ["--enroll", "c0e_test", "--name", "box.example.com"]);
    expect(r.code).toBe(0);
    expect(r.log).toContain("c0mpute plugin install nixamp name=box\n");
    expect(r.out).toContain("nixamp    installed; sign in once to start it: nixamp login --device");
    // Left out when the services are named without it.
    const without = run("Linux", ["--enroll", "c0e_test", "--services", "storage,hosting"]);
    expect(without.log).not.toContain("plugin install nixamp");
    // It failing is a warning; the node is still set up.
    const failed = run("Linux", ["--enroll", "c0e_test", "--services", "storage,radio"], { nixampFails: true });
    expect(failed.code).toBe(0);
    expect(failed.out).toContain("warning: nixamp was not installed; the node itself is fine");
    expect(failed.out).not.toContain("nixamp    installed");
    // A dedicated rent-a-mac host runs nothing else.
    expect(run("Darwin", ["--enroll", "c0e_test", "--kinds", "mac"]).log).not.toContain("plugin install nixamp");
  }, 30_000);

  test("--allow-sleep leaves suspend alone", () => {
    const r = run("Linux", ["--enroll", "c0e_test", "--allow-sleep"]);
    expect(r.code).toBe(0);
    expect(r.log).not.toContain("mask sleep.target");
  });

  test("--no-rent: nothing in containers, the standard jobs stay, no guard, no Docker", () => {
    const r = run("Linux", ["--enroll", "c0e_test", "--no-rent"]);
    expect(r.code).toBe(0);
    expect(readFileSync(join(r.home, ".config/c0mpute/config.toml"), "utf8")).toContain('roles = ["storage", "gateway", "verifier", "tts", "stt", "crawl", "hosting", "embed", "inference", "mailbox"]');
    expect(r.log).not.toContain("c0mpute-guard");
    expect(r.log).not.toContain("usermod");
  });

  test("where AppArmor restricts user namespaces, the worker's Playwright Chromium gets a profile; elsewhere nothing is written", () => {
    const r = run("Linux", ["--enroll", "c0e_test"], { userns: "1" });
    expect(r.code).toBe(0);
    const profile = readFileSync(join(r.root, "etc/apparmor.d/c0mpute-chromium"), "utf8");
    // Only this user's Playwright browsers, both the headless shells and the full builds, and only userns.
    expect(profile).toContain(
      `profile c0mpute-chromium ${r.home}/.cache/ms-playwright/chromium{,_headless_shell}-[0-9]*/chrome-*/{chrome,chrome-headless-shell,headless_shell} flags=(unconfined) {`,
    );
    expect(profile).toContain("\n  userns,\n");
    // Ubuntu 24.04 (AppArmor 4.0) does not declare @{exec_path}: a profile that uses it never loads.
    expect(profile).not.toContain("@{exec_path}");
    expect(r.log).toContain("sudo apparmor_parser -r -W /etc/apparmor.d/c0mpute-chromium");
    expect(r.out).toContain("AppArmor lets the worker's Chromium start its sandbox");
    // Loaded before the worker is restarted, so its start-up probe finds a browser that works.
    expect(r.log.indexOf("apparmor_parser -r")).toBeLessThan(r.log.indexOf("restart c0mpute-worker.service"));

    const off = run("Linux", ["--enroll", "c0e_test"]);
    expect(off.code).toBe(0);
    expect(off.log).not.toContain("apparmor_parser");
    expect(existsSync(join(off.root, "etc/apparmor.d/c0mpute-chromium"))).toBe(false);
    // A Mac has no AppArmor, whatever sysctl answers.
    expect(run("Darwin", ["--enroll", "c0e_test"], { userns: "1" }).log).not.toContain("apparmor_parser");
  });

  test("the mac kind is refused on Linux", () => {
    const r = run("Linux", ["--enroll", "c0e_test", "--kinds", "mac"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("--kinds mac needs a Mac");
  });
});

describe("operator.sh on a Mac", () => {
  test("stores and hosts, with the worker under launchd and no sudo at all", () => {
    const r = run("Darwin", ["--enroll", "c0e_test", "--name", "mini.example.com"]);
    expect(r.out).toContain("done: this node is set up as mini.example.com");
    expect(r.code).toBe(0);
    expect(r.log).not.toContain("sudo ");
    expect(r.log).not.toContain("systemctl");
    const data = join(r.home, "Library/Application Support/com.c0mpute.c0mpute");
    const cfg = readFileSync(join(data, "config.toml"), "utf8");
    expect(cfg).toContain('roles = ["storage", "gateway", "verifier", "tts", "stt", "crawl", "hosting", "embed", "inference", "mailbox"]');
    expect(cfg).not.toContain("[rent]");
    expect(cfg).toContain(`root = "${data}"`);
    // No size of its own: everything but 20 GiB is shared.
    expect(cfg).not.toContain("max_bytes");
    expect(cfg).not.toContain("cap_bytes");
    const plist = readFileSync(join(r.home, "Library/LaunchAgents/com.c0mpute.worker.plist"), "utf8");
    expect(plist).toContain("<string>/usr/bin/caffeinate</string><string>-s</string>");
    expect(plist).toContain(`<string>${r.home}/.c0mpute/bin/c0mpute</string><string>worker</string><string>start</string>`);
    expect(plist).toContain("<key>KeepAlive</key><true/>");
    expect(r.log).toMatch(/launchctl bootstrap gui\/\d+ .*com\.c0mpute\.worker\.plist/);
    expect(r.out).toContain("worker    running under launchd");
    expect(r.out).toContain("storage   on, hosting on (all the disk but 20 GiB, which stays free)");
  });

  test("--authorize-key on a Mac adds the key and turns Remote Login on, with one sudo prompt; --no-ssh leaves it alone", () => {
    const key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIEGfzpbNqzdqKussu3QRaoO3mLP0OC63pTjTgebwLNo me@box";
    const r = run("Darwin", ["--enroll", "c0e_test", "--authorize-key", key]);
    expect(r.code).toBe(0);
    expect(readFileSync(join(r.home, ".ssh/authorized_keys"), "utf8")).toContain(key);
    expect(r.log).toContain("sudo -v");
    expect(r.log).toContain("sudo launchctl load -w /System/Library/LaunchDaemons/ssh.plist");
    expect(r.out).toContain("Remote Login is on");
    expect(r.out).toContain("reach it with: ssh ");
    const off = run("Darwin", ["--enroll", "c0e_test", "--authorize-key", key, "--no-ssh"]);
    expect(off.code).toBe(0);
    expect(off.log).not.toContain("sudo ");
    expect(readFileSync(join(off.home, ".ssh/authorized_keys"), "utf8")).toContain(key);
    // --ssh alone: the server on, no key added.
    const on = run("Darwin", ["--enroll", "c0e_test", "--ssh"]);
    expect(on.log).toContain("sudo launchctl load -w /System/Library/LaunchDaemons/ssh.plist");
    expect(existsSync(join(on.home, ".ssh/authorized_keys"))).toBe(false);
  });

  test("--authorize-key on Linux turns the SSH server on too", () => {
    const r = run("Linux", ["--enroll", "c0e_test", "--authorize-key", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIEGfzpbNqzdqKussu3QRaoO3mLP0OC63pTjTgebwLNo me@box"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/the SSH server is on \((ssh|sshd)\)|could not turn the SSH server on/);
  });

  test("--kinds mac: a dedicated rent-a-mac host, set up by the CLI, with nothing else written to the config", () => {
    const r = run("Darwin", ["--enroll", "c0e_test", "--kinds", "mac"]);
    expect(r.code).toBe(0);
    expect(r.log).toContain("c0mpute rent host enable mac");
    expect(r.out).toContain("rent only: a dedicated rent-a-mac host");
    expect(r.out).toContain("ready to lease: Mac16,10");
    const cfg = readFileSync(join(r.home, "Library/Application Support/com.c0mpute.c0mpute/config.toml"), "utf8");
    expect(cfg).not.toContain("[storage]");
    expect(existsSync(join(r.home, "Library/LaunchAgents/com.c0mpute.worker.plist"))).toBe(true);
  });

  test("Linux rental kinds are refused on a Mac, before anything is installed", () => {
    const r = run("Darwin", ["--enroll", "c0e_test", "--kinds", "desktop"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("--kinds on a Mac: only mac");
    expect(r.log).not.toContain("installer");
  });
});

describe("operator.sh --help", () => {
  test("from a file it prints its own header; piped into bash it says where the help is", () => {
    const file = run("Linux", ["--help"]);
    expect(file.code).toBe(0);
    expect(file.out).toContain("--enroll <c0e_...>");
    expect(file.out).toContain("On a Mac the only kind is mac");
    expect(file.out).not.toContain("set -euo pipefail");
    const piped = run("Linux", ["--help"], { stdinScript: true });
    expect(piped.code).toBe(0);
    expect(piped.out).toContain("docs/node-operator.md");
  });
});
