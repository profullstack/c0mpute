#!/usr/bin/env bash
# Build the base disk of a rented desktop VM: Debian 13 with one desktop
# environment installed and the first-boot unit that sets up the renter.
#
#   rent/desktop-vm/build-base.sh xfce|kde|gnome out/base.qcow2
#
# Needs qemu-system-x86_64, qemu-img, python3 and read/write on /dev/kvm. No
# root: the image is made by booting Debian's own cloud image once under KVM
# with cloud-init told (over SMBIOS) to install the desktop and power off.
set -euo pipefail

FLAVOR="${1:?flavor: xfce, kde or gnome}"; OUT="${2:?output qcow2 path}"
HERE="$(cd "$(dirname "$0")" && pwd)"
# Debian 13 "generic" (not genericcloud: that kernel has no graphics drivers).
IMG_URL="${C0_DEBIAN_IMAGE_URL:-https://cloud.debian.org/images/cloud/trixie/latest/debian-13-generic-amd64.qcow2}"
SUMS_URL="${IMG_URL%/*}/SHA512SUMS"
DISK_GB="${C0_DISK_GB:-30}"; MEM_MB="${C0_BUILD_MEM_MB:-4096}"; CPUS="${C0_BUILD_CPUS:-4}"
TIMEOUT_S="${C0_BUILD_TIMEOUT_S:-3000}"

case "$FLAVOR" in
  xfce)  PKGS="xfce4 xfce4-terminal xfce4-taskmanager mousepad lightdm lightdm-gtk-greeter dbus-x11 xserver-xorg-core xserver-xorg-input-libinput" ;;
  kde)   PKGS="kde-plasma-desktop sddm konsole dolphin kate plasma-nm" ;;
  gnome) PKGS="gnome-core" ;;
  *) echo "flavor: xfce, kde or gnome" >&2; exit 1 ;;
esac
COMMON="sudo firefox-esr fonts-dejavu fonts-noto-color-emoji curl ca-certificates git nano htop"

[ -r /dev/kvm ] && [ -w /dev/kvm ] || { echo "/dev/kvm is not usable by $(id -un)" >&2; exit 1; }
WORK="$(mktemp -d "${TMPDIR:-/var/tmp}/c0-desktop-vm.XXXXXX")"
trap 'kill "$HTTP" 2>/dev/null || true; rm -rf "$WORK"' EXIT
mkdir -p "$(dirname "$OUT")" "$WORK/seed"

echo "== base image"
curl -fsSL --retry 3 "$IMG_URL" -o "$WORK/disk.qcow2"
want="$(curl -fsSL --retry 3 "$SUMS_URL" | awk -v f="${IMG_URL##*/}" '$2 == f {print $1}')"
got="$(sha512sum "$WORK/disk.qcow2" | awk '{print $1}')"
[ -n "$want" ] && [ "$want" = "$got" ] || { echo "the Debian image does not match its published SHA512" >&2; exit 1; }
qemu-img resize -q "$WORK/disk.qcow2" "${DISK_GB}G"

echo "== cloud-init seed ($FLAVOR)"
: > "$WORK/seed/vendor-data"
printf 'instance-id: c0-desktop-build\nlocal-hostname: c0-desktop\n' > "$WORK/seed/meta-data"
{
  cat <<EOF
#cloud-config
growpart: {mode: auto, devices: ["/"]}
write_files:
  - path: /usr/local/sbin/c0-rental-setup
    permissions: "0755"
    encoding: b64
    content: $(base64 -w0 "$HERE/guest/c0-rental-setup")
  - path: /etc/systemd/system/c0-rental-setup.service
    permissions: "0644"
    encoding: b64
    content: $(base64 -w0 "$HERE/guest/c0-rental-setup.service")
  - path: /etc/c0-desktop-flavor
    content: "$FLAVOR\n"
runcmd:
  - [sh, -c, "export DEBIAN_FRONTEND=noninteractive; apt-get update -q && apt-get install -y -q $PKGS $COMMON > /var/log/c0-build.log 2>&1 && echo ok > /var/log/c0-build.status || echo failed > /var/log/c0-build.status"]
  - [systemctl, enable, c0-rental-setup.service]
  - [systemctl, set-default, graphical.target]
  # A rented boot must not wait on cloud-init or on a network that is not there yet.
  - [touch, /etc/cloud/cloud-init.disabled]
  - [sh, -c, "systemctl disable systemd-networkd-wait-online.service NetworkManager-wait-online.service 2>/dev/null || true"]
  - [sh, -c, "apt-get clean; rm -rf /var/lib/apt/lists/*; cloud-init clean --logs || true; fstrim -av || true"]
  - [sh, -c, "cat /var/log/c0-build.status > /dev/ttyS0; poweroff"]
EOF
} > "$WORK/seed/user-data"

# cloud-init reads the seed over the VM's own NAT (10.0.2.2 is this machine, loopback only).
PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')"
( cd "$WORK/seed" && exec python3 -m http.server "$PORT" --bind 127.0.0.1 >/dev/null 2>&1 ) &
HTTP=$!

echo "== installing $FLAVOR under KVM (up to $((TIMEOUT_S / 60)) min)"
timeout "$TIMEOUT_S" qemu-system-x86_64 \
  -enable-kvm -cpu host -machine q35 -m "$MEM_MB" -smp "$CPUS" \
  -drive "file=$WORK/disk.qcow2,if=virtio,cache=unsafe,discard=unmap" \
  -nic user,model=virtio-net-pci \
  -smbios "type=1,serial=ds=nocloud;s=http://10.0.2.2:$PORT/" \
  -display none -serial "file:$WORK/serial.log" -no-reboot \
  || { echo "the build VM did not finish in time" >&2; tail -30 "$WORK/serial.log" >&2; exit 1; }
status="$(tr -d '\r' < "$WORK/serial.log" | grep -E '^(ok|failed)$' | tail -1 || true)"
[ "$status" = ok ] || { echo "the desktop packages did not install (status: ${status:-none})" >&2; tail -40 "$WORK/serial.log" >&2; exit 1; }

echo "== compacting"
qemu-img convert -q -O qcow2 -c "$WORK/disk.qcow2" "$OUT"
qemu-img info "$OUT" | grep -E 'virtual size|disk size'
echo "built $OUT ($FLAVOR)"
