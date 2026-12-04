#!/bin/sh
# The container of a rented desktop VM: boot the desktop under KVM with QEMU's
# VNC server on 5901 (the port the node publishes on the host's loopback), then
# run the node's own command, which ends the container when the rental does.
#
# From the node (docker create -e ...):
#   VNC_PW     the rental's password: the VNC password and the renter's login password
#   C0_USER    the renter's user name in the VM (default c0)
# The VM takes the container's memory and CPU limits, less what QEMU needs itself.
set -eu

: "${VNC_PW:?VNC_PW is not set}"
USER_NAME="${C0_USER:-c0}"
[ -r /dev/kvm ] && [ -w /dev/kvm ] || { echo "desktop-vm: /dev/kvm is not usable in this container (the host needs KVM and the node must pass it in)" >&2; exit 1; }

mem_mb=3072
if [ -r /sys/fs/cgroup/memory.max ]; then
  max="$(cat /sys/fs/cgroup/memory.max)"
  case "$max" in ''|max) ;; *) mem_mb=$(( max / 1048576 - 768 )) ;; esac
fi
[ "$mem_mb" -ge 1536 ] || mem_mb=1536
cpus=2
if [ -r /sys/fs/cgroup/cpu.max ]; then
  read -r quota period < /sys/fs/cgroup/cpu.max || true
  case "${quota:-max}" in max) cpus="$(nproc)" ;; *) cpus=$(( (quota + period - 1) / period )) ;; esac
fi
[ "$cpus" -ge 1 ] || cpus=1

DISK="${C0_VM_DIR:-/vm/run}/disk.qcow2"
[ -f "$DISK" ] || qemu-img create -q -f qcow2 -b /vm/base.qcow2 -F qcow2 "$DISK"
b64() { printf '%s' "$1" | base64 -w0; }

# The renter and their password reach the guest as systemd credentials (SMBIOS type 11).
# VNC auth uses the first 8 characters of the password; viewers cut it the same way.
qemu-system-x86_64 \
  -enable-kvm -cpu host -machine q35 -m "$mem_mb" -smp "$cpus" \
  -drive "file=$DISK,if=virtio,cache=unsafe,discard=unmap" \
  -nic user,model=virtio-net-pci \
  -device "virtio-vga,xres=${C0_XRES:-1280},yres=${C0_YRES:-800}" -display none \
  -object "secret,id=vncpw,data=$VNC_PW" -vnc "0.0.0.0:1,password-secret=vncpw" \
  -usb -device usb-tablet -device virtio-rng-pci \
  -smbios "type=11,value=io.systemd.credential.binary:c0.user=$(b64 "$USER_NAME")" \
  -smbios "type=11,value=io.systemd.credential.binary:c0.password=$(b64 "$VNC_PW")" \
  -serial "file:${C0_VM_DIR:-/vm/run}/serial.log" \
  -monitor "unix:${C0_VM_DIR:-/vm/run}/monitor.sock,server=on,wait=off" &
echo "desktop-vm: $(cat /vm/flavor 2>/dev/null || echo desktop) for $USER_NAME, ${mem_mb} MB, ${cpus} vCPU"

[ $# -gt 0 ] || set -- sh -c 'wait'
exec "$@"
