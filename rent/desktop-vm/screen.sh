#!/bin/sh
# desktop-vm-screen [file.ppm]: dump the VM's screen through QEMU's monitor.
# For the image's smoke test and for support; the monitor socket never leaves
# the container.
set -eu
out="${1:-/vm/run/screen.ppm}"
rm -f "$out"
printf 'screendump %s\n' "$out" | socat - "unix:/vm/run/monitor.sock" >/dev/null 2>&1
for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$out" ] && exit 0; sleep 0.5; done
echo "no screen dump (is the VM running?)" >&2
exit 1
