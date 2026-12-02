#!/bin/bash
# Pack the extension into dist/c0mpute-extension.zip (manifest at the zip root).
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf dist && mkdir -p dist
zip -qr dist/c0mpute-extension.zip manifest.json popup.html popup.css icons src -x 'src/*.test.js'
unzip -l dist/c0mpute-extension.zip
