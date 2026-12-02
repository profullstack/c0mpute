#!/usr/bin/env sh
# Give this node's hosted apps a VM each: install Kata Containers and register
# it with docker as the runtime "kata", which `[apps] isolation = "auto"`
# (the default) then uses for every app it starts (docs/apps.md).
#
# Run as root, once per host:   sudo sh scripts/install-kata.sh
#
# What it does, in order, stopping at the first problem:
#   1. checks /dev/kvm, docker, zstd and free disk (the static release unpacks
#      to ~2.3 GB under /opt/kata; it refuses to leave docker's disk under
#      KATA_MIN_FREE_GB, default 21, the apps disk floor plus a margin);
#   2. downloads the pinned kata-static release and checks its sha256;
#   3. unpacks it at / (everything lands in /opt/kata), links the runtime-rs
#      shim onto PATH, and writes /etc/kata-containers/runtime-rs/configuration.toml
#      (the QEMU default with a smaller per-VM memory floor, KATA_DEFAULT_MEMORY_MB);
#   4. merges {"runtimes": {"kata": ...}} into /etc/docker/daemon.json, keeping
#      every other key (backup next to it), and RELOADS docker: running
#      containers keep running;
#   5. boots a throwaway container under kata and checks it has its own
#      kernel. If that fails it takes the "kata" entry back out and reloads,
#      so docker is left as it was.
#
# Env: KATA_VERSION / KATA_SHA256 (both, to use another release),
#      KATA_DEFAULT_MEMORY_MB (512), KATA_MIN_FREE_GB (21).
set -eu

say()  { printf '\033[1;36m→\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m✓\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m✗\033[0m %s\n' "$*" >&2; exit 1; }

KATA_VERSION="${KATA_VERSION:-4.4.0}"
case "$(uname -m)" in
  x86_64)  arch=amd64; pinned=ccbc0cbc591089d0c57012b78da64b23ef43e0bac0f869dc7bfebe8588c33986 ;;
  aarch64) arch=arm64; pinned=9dd4407d4b756858fe9ce33322a605f5a932743839a8ec47108e8513dcc3aaa3 ;;
  *) die "no Kata static release for $(uname -m)" ;;
esac
if [ "$KATA_VERSION" = 4.4.0 ]; then KATA_SHA256="${KATA_SHA256:-$pinned}"; fi
[ -n "${KATA_SHA256:-}" ] || die "KATA_VERSION=$KATA_VERSION needs KATA_SHA256 (from the release page's asset digest)"
MEM_MB="${KATA_DEFAULT_MEMORY_MB:-512}"
MIN_FREE_GB="${KATA_MIN_FREE_GB:-21}"
NEED_GB=4 # download (~1 GB) + unpacked (~2.3 GB) + slack

[ "$(id -u)" = 0 ] || die "run as root: sudo sh $0"
[ -e /dev/kvm ] || die "no /dev/kvm: this machine cannot run KVM guests (enable virtualization / nested virtualization)"
command -v docker >/dev/null 2>&1 || die "docker is not installed"
command -v zstd >/dev/null 2>&1 || die "zstd is needed to unpack the release (apt-get install zstd)"
command -v python3 >/dev/null 2>&1 || die "python3 is needed to merge /etc/docker/daemon.json safely"

free_gb() { df -BG --output=avail "$1" | tail -1 | tr -dc 0-9; }
docker_root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)
mkdir -p /opt
if [ "$(df --output=source /opt | tail -1)" = "$(df --output=source "$docker_root" | tail -1)" ]; then
  left=$(( $(free_gb /opt) - NEED_GB ))
  [ "$left" -ge "$MIN_FREE_GB" ] || die "/opt shares docker's disk and would be left with ~${left} GB free (keeps ${MIN_FREE_GB} GB); free space first or set KATA_MIN_FREE_GB"
else
  [ "$(free_gb /opt)" -ge "$NEED_GB" ] || die "/opt needs ${NEED_GB} GB free"
fi

# 1-2. download + verify (not in /tmp: it may be a small tmpfs)
asset="kata-static-${KATA_VERSION}-${arch}.tar.zst"
dl=$(mktemp -d /opt/.kata-download.XXXXXX)
trap 'rm -rf "$dl"' EXIT
say "downloading $asset"
curl --proto '=https' --tlsv1.2 -fsSL -o "$dl/$asset" \
  "https://github.com/kata-containers/kata-containers/releases/download/${KATA_VERSION}/${asset}"
echo "$KATA_SHA256  $dl/$asset" | sha256sum -c --quiet - || die "sha256 mismatch for $asset"
ok "sha256 verified"

# 3. unpack + shim + config
[ ! -e /opt/kata ] || mv /opt/kata "/opt/kata.old.$(date +%Y%m%d%H%M%S)"
tar --zstd -xf "$dl/$asset" -C / ./opt/kata
rm -f "$dl/$asset"
shim=/opt/kata/runtime-rs/bin/containerd-shim-kata-v2
[ -x "$shim" ] || die "no runtime-rs shim at $shim in this release"
ln -sf "$shim" /usr/local/bin/containerd-shim-kata-v2
src=/opt/kata/share/defaults/kata-containers/runtime-rs/configuration.toml
conf=/etc/kata-containers/runtime-rs/configuration.toml
mkdir -p "$(dirname "$conf")"
sed "s/^default_memory = .*/default_memory = ${MEM_MB}/" "$src" > "$conf"
mkdir -p /etc/kata-containers && ln -sf "$conf" /etc/kata-containers/configuration.toml
ok "Kata ${KATA_VERSION} in /opt/kata (config $conf, default_memory ${MEM_MB} MiB)"

# 4. register with docker (merge, never overwrite) and reload
daemon=/etc/docker/daemon.json
mkdir -p /etc/docker
[ -f "$daemon" ] && cp -p "$daemon" "$daemon.bak-kata-$(date +%Y%m%d%H%M%S)"
set_runtime() { # add | remove
  python3 - "$daemon" "$1" "$conf" <<'PY'
import json, os, sys
path, action, conf = sys.argv[1:4]
d = {}
if os.path.exists(path) and os.path.getsize(path) > 0:
    d = json.load(open(path))
rt = d.setdefault("runtimes", {})
if action == "add":
    rt["kata"] = {"runtimeType": "io.containerd.kata.v2", "options": {"ConfigPath": conf}}
else:
    rt.pop("kata", None)
    if not rt:
        d.pop("runtimes")
tmp = path + ".tmp"
with open(tmp, "w") as f:
    json.dump(d, f, indent=2)
    f.write("\n")
json.load(open(tmp))
os.replace(tmp, path)
PY
}
set_runtime add
systemctl reload docker
sleep 2
docker info --format '{{json .Runtimes}}' | grep -q '"kata"' || { set_runtime remove; systemctl reload docker; die "docker did not pick up the kata runtime after reload; daemon.json restored"; }
ok "docker runtime \"kata\" registered (reload, running containers untouched)"

# 5. prove it: a different kernel answers inside
host_kernel=$(uname -r)
if guest_kernel=$(timeout 180 docker run --rm --runtime kata busybox:1.36 uname -r 2>&1) && [ -n "$guest_kernel" ] && [ "$guest_kernel" != "$host_kernel" ]; then
  ok "a kata container boots its own kernel ($guest_kernel; host $host_kernel)"
  say "apps started from now on run in a VM each ([apps] isolation = \"auto\"); running apps move over as they restart"
else
  set_runtime remove
  systemctl reload docker
  die "test container under kata failed (${guest_kernel:-no output}); runtime removed from docker again, Kata left in /opt/kata"
fi
