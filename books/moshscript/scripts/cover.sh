#!/usr/bin/env bash
# Renders assets/cover.html (pure type, no image) to assets/cover.jpg.
# Only needed when the cover changes; the build uses the committed cover.jpg.
set -euo pipefail
cd "$(dirname "$0")/../assets"
CHROME=$(command -v google-chrome || command -v chromium || command -v chromium-browser)
"$CHROME" --headless=new --no-sandbox --hide-scrollbars --force-device-scale-factor=1 \
  --window-size=1024,1536 --virtual-time-budget=8000 \
  --screenshot="$PWD/cover.png" "file://$PWD/cover.html"
python3 -c "from PIL import Image; Image.open('cover.png').convert('RGB').save('cover.jpg', quality=88)" 2>/dev/null \
  || convert cover.png -quality 88 cover.jpg
rm -f cover.png
