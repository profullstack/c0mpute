#!/usr/bin/env bash
# Build one desktop-vm image end to end and prove it: base disk, container
# image, smoke test. What desktop-vm.yml runs per flavor, for a machine of
# your own with KVM and Docker. Run from the repo root.
#
#   rent/desktop-vm/pipeline.sh kde
set -euo pipefail
FLAVOR="${1:?flavor: xfce, kde or gnome}"
HERE="$(cd "$(dirname "$0")" && pwd)"
"$HERE/build-base.sh" "$FLAVOR" out/base.qcow2
docker build -q -f "$HERE/Dockerfile" --build-arg "FLAVOR=$FLAVOR" -t "c0mpute-desktop-vm:$FLAVOR" .
"$HERE/smoke.sh" "c0mpute-desktop-vm:$FLAVOR"
mkdir -p out/shots
cp out/smoke/screen.ppm "out/shots/$FLAVOR.ppm"
echo "pipeline passed: c0mpute-desktop-vm:$FLAVOR"
