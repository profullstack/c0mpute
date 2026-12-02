#!/usr/bin/env bash
# Pin the Umbrel app to the newest c0mpute-worker release (tag + digest).
# Run from the store root. Prints "<tag> <digest>".
set -euo pipefail
img=profullstack/c0mpute-worker
tok=$(curl -fsS "https://ghcr.io/token?scope=repository:$img:pull" | jq -r .token)
tag=$(curl -fsS -H "Authorization: Bearer $tok" "https://ghcr.io/v2/$img/tags/list" \
  | jq -r '.tags[]' | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -1)
dig=$(curl -fsSI -H "Authorization: Bearer $tok" -H "Accept: application/vnd.oci.image.index.v1+json" \
  "https://ghcr.io/v2/$img/manifests/$tag" | tr -d '\r' | awk 'tolower($1)=="docker-content-digest:"{print $2}')
if [ -z "$tag" ] || [ -z "$dig" ]; then echo "could not resolve tag/digest" >&2; exit 1; fi
sed -i -E "s#(image: ghcr.io/$img:)[^ ]+#\1$tag@$dig#" c0mpute-node/docker-compose.yml
sed -i -E "s#^version: \".*\"#version: \"$tag\"#" c0mpute-node/umbrel-app.yml
echo "$tag $dig"
