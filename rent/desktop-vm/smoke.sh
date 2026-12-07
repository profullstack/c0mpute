#!/usr/bin/env bash
# Prove a desktop-vm image works the way the node runs it: start the container
# with KVM and a rental's password, wait for the guest to make the renter's
# user, check VNC answers on the published port, then look at the screen and
# require a drawn desktop (not a black screen or a text console). The screen
# is kept in out/smoke/screen.ppm (and .png when netpbm is installed).
#
#   rent/desktop-vm/smoke.sh c0mpute-desktop-vm:kde
set -euo pipefail

IMAGE="${1:?image}"
NAME="c0-desktop-smoke-$$"
PW="Smoke-Test-Pass-9"
USER_NAME="alice"
PORT="${C0_SMOKE_PORT:-28999}"
WAIT_S="${C0_SMOKE_WAIT_S:-420}"
SETTLE_S="${C0_SMOKE_SETTLE_S:-240}"
OUT="out/smoke"; mkdir -p "$OUT"
gid="$(stat -c %g /dev/kvm)"

cleanup() { docker logs "$NAME" > "$OUT/container.log" 2>&1 || true; docker cp "$NAME:/vm/run/serial.log" "$OUT/serial.log" >/dev/null 2>&1 || true; docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

# The node's own flags for a VM desktop (create_argv in rent.rs), and a CMD that just waits.
docker run -d --name "$NAME" \
  --memory 6144m --memory-swap 6144m --cpus 4 --pids-limit 1024 \
  --security-opt no-new-privileges --cap-drop ALL --shm-size 1g \
  --device /dev/kvm --group-add "$gid" \
  -p "127.0.0.1:$PORT:5901/tcp" \
  -e "VNC_PW=$PW" -e "C0_USER=$USER_NAME" -e TZ=Etc/UTC \
  "$IMAGE" sh -c 'sleep 3600' >/dev/null

echo "== waiting for the guest (up to ${WAIT_S}s)"
ok=0
for _ in $(seq 1 $((WAIT_S / 5))); do
  docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null | grep -q true || { echo "the container stopped"; docker logs "$NAME" | tail -20; exit 1; }
  if docker exec "$NAME" sh -c 'grep -q "c0-rental-setup: desktop for '"$USER_NAME"'" /vm/run/serial.log 2>/dev/null'; then ok=1; break; fi
  sleep 5
done
[ "$ok" = 1 ] || { echo "the guest never ran c0-rental-setup for $USER_NAME"; docker exec "$NAME" sh -c 'tail -30 /vm/run/serial.log' || true; exit 1; }
echo "ok    the guest made the renter's user ($USER_NAME)"
# Issue #799: the guest turns its idle lock, blanking and suspend off before the desktop starts.
docker exec "$NAME" sh -c 'grep -q "c0-rental-setup: idle lock off" /vm/run/serial.log' || { echo "the guest did not turn the idle lock off"; exit 1; }
echo "ok    the idle lock is off"

# QEMU's VNC server answers on the published loopback port with the RFB greeting.
greeting="$(timeout 5 bash -c "exec 3<>/dev/tcp/127.0.0.1/$PORT; head -c 12 <&3" 2>/dev/null || true)"
case "$greeting" in RFB\ 003.*) echo "ok    VNC answers on 127.0.0.1:$PORT ($(printf '%s' "$greeting" | tr -d '\n'))" ;; *) echo "VNC did not answer on $PORT (got: $greeting)"; exit 1 ;; esac

# A desktop is on the screen once the display manager has logged the renter in: many colors,
# at the size we asked for. A text console or a blank screen has a handful.
echo "== waiting for the desktop to draw (up to ${SETTLE_S}s)"
colors=0
for _ in $(seq 1 $((SETTLE_S / 10))); do
  sleep 10
  docker exec "$NAME" desktop-vm-screen /vm/run/screen.ppm >/dev/null 2>&1 || continue
  docker cp "$NAME:/vm/run/screen.ppm" "$OUT/screen.ppm" >/dev/null 2>&1 || continue
  read -r size colors < <(python3 - "$OUT/screen.ppm" <<'PY'
import sys
d = open(sys.argv[1], "rb").read()
# P6 header: magic, width, height, maxval, then one whitespace byte and the pixels.
parts, i = [], 0
while len(parts) < 4:
    while d[i:i+1].isspace(): i += 1
    if d[i:i+1] == b"#":
        while d[i:i+1] != b"\n": i += 1
        continue
    j = i
    while not d[j:j+1].isspace(): j += 1
    parts.append(d[i:j]); i = j
px = d[i+1:]
w, h = int(parts[1]), int(parts[2])
step = max(1, (len(px) // 3) // 20000) * 3
print(f"{w}x{h}", len({px[k:k+3] for k in range(0, len(px) - 2, step)}))
PY
  ) || continue
  [ "${colors:-0}" -ge 64 ] && break
done
command -v pnmtopng >/dev/null 2>&1 && pnmtopng "$OUT/screen.ppm" > "$OUT/screen.png" 2>/dev/null || true
[ "${colors:-0}" -ge 64 ] || { echo "no desktop on the screen after ${SETTLE_S}s (${size:-no dump}, ${colors:-0} colors): see $OUT/screen.ppm"; exit 1; }
echo "ok    a desktop is on the screen ($size, $colors colors sampled)"

echo "smoke test passed: $IMAGE"
