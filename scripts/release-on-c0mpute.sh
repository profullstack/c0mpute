#!/usr/bin/env bash
# Publish a c0mpute release without GitHub Actions.
#
# release.yml builds, signs and publishes a release on GitHub's runners. This
# does the same from archives built elsewhere: the Linux and Windows binaries by
# `c0mpute ci` on a builder node (the release-* jobs in c0mpute.toml), the two
# macOS binaries on a Mac (they can only be built there). It checks, signs and
# publishes exactly as release.yml's `publish` job does, and refuses to publish
# an incomplete or unsigned release.
#
# Usage:
#   scripts/release-on-c0mpute.sh build   <tag> <dist-dir>   run the c0mpute ci jobs, pack the extras
#   scripts/release-on-c0mpute.sh publish <tag> <dist-dir>   check, sign, upload, publish
#
# <tag> is vX.Y.Z and must already exist on the remote, on the commit the
# archives were built from. <dist-dir> must hold every archive below and its
# .sha256 before `publish`:
#
#   c0mpute-linux-x86_64.tar.gz    c0mpute-linux-aarch64.tar.gz
#   c0mpute-darwin-x86_64.tar.gz   c0mpute-darwin-aarch64.tar.gz
#   c0mpute-windows-x86_64.zip     c0mpute-plugins.tar.gz   c0mpute-tui.tar.gz
#
# The macOS archives, on the Mac, at the tag:
#   for t in aarch64 x86_64; do
#     cargo build --release --bin c0mpute --target $t-apple-darwin
#     tar -czf c0mpute-darwin-$t.tar.gz -C target/$t-apple-darwin/release c0mpute
#     shasum -a 256 c0mpute-darwin-$t.tar.gz > c0mpute-darwin-$t.tar.gz.sha256
#   done
#
# Signing key (source of truth: logicsrc team vault c0mpute--signing), one of:
#   MINISIGN_SECRET_KEY_FILE=/path/to/minisign.key
#   MINISIGN_SECRET_KEY='untrusted comment: ...'   (the key text)
#   MINISIGN_SECRET_KEY_B64=...                    (the key text, base64)
# and MINISIGN_PASSWORD. Needs gh (signed in), minisign 0.12, sha256sum, curl.
set -euo pipefail

WANT="c0mpute-linux-x86_64.tar.gz c0mpute-linux-aarch64.tar.gz c0mpute-darwin-x86_64.tar.gz c0mpute-darwin-aarch64.tar.gz c0mpute-windows-x86_64.zip c0mpute-plugins.tar.gz c0mpute-tui.tar.gz"
CI_JOBS="release-linux-x86_64 release-linux-aarch64 release-windows-x86_64"

die() { echo "error: $*" >&2; exit 1; }
usage() { sed -n '2,36p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

cmd="${1:-}"; [ -n "$cmd" ] || usage 2
case "$cmd" in -h|--help|help) usage 0 ;; esac
TAG="${2:-}"; DIST="${3:-}"
[ -n "$TAG" ] && [ -n "$DIST" ] || usage 2
printf '%s' "$TAG" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$' || die "tag must look like v1.2.3, got $TAG"
ROOT=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$DIST"; DIST=$(cd "$DIST" && pwd)
REPO="${GH_REPO:-profullstack/c0mpute}"

# The commit a tag names, read from the remote: a local tag nobody else has is not a release.
tag_commit() {
  git -C "$ROOT" ls-remote --tags origin "refs/tags/$TAG^{}" "refs/tags/$TAG" | sort -k2 -r | head -n 1 | cut -f1
}

build() {
  commit=$(tag_commit); [ -n "$commit" ] || die "$TAG is not on the remote yet (git tag $TAG <commit> && git push origin $TAG)"
  git -C "$ROOT" cat-file -e "$commit^{commit}" 2>/dev/null || git -C "$ROOT" fetch -q origin "refs/tags/$TAG:refs/tags/$TAG"
  echo "== building $TAG ($commit) on c0mpute ci"
  for job in $CI_JOBS; do
    # --ref: exactly the tagged commit, with that commit's own c0mpute.toml.
    (cd "$ROOT" && c0mpute ci run --ref "$commit" --job "$job" --artifacts "$DIST/.ci") || die "ci job $job failed"
    find "$DIST/.ci/$job" -type f \( -name 'c0mpute-*.tar.gz*' -o -name 'c0mpute-*.zip*' \) -exec cp {} "$DIST/" \;
  done
  echo "== packing the plugin and TUI archives from the tagged tree"
  tree=$(mktemp -d); trap 'rm -rf "$tree"' EXIT
  git -C "$ROOT" archive "$commit" | tar -x -C "$tree"
  sh "$tree/scripts/pack-release-extras.sh" "$tree" "$DIST"
  echo "== in $DIST:"; (cd "$DIST" && ls -1 c0mpute-* 2>/dev/null) || true
  missing=""; for a in $WANT; do [ -s "$DIST/$a" ] && [ -s "$DIST/$a.sha256" ] || missing="$missing $a"; done
  [ -z "$missing" ] || echo "still missing (the macOS archives come from a Mac):$missing"
}

publish() {
  command -v minisign >/dev/null || die "minisign is not installed (release.yml pins 0.12)"
  command -v gh >/dev/null || die "gh is not installed"
  [ -n "${MINISIGN_PASSWORD:-}" ] || die "MINISIGN_PASSWORD is not set"
  commit=$(tag_commit); [ -n "$commit" ] || die "$TAG is not on the remote"
  pub=$(mktemp); git -C "$ROOT" show "$commit:minisign.pub" > "$pub" 2>/dev/null || die "minisign.pub is missing at $TAG; not publishing"
  version=${TAG#v}
  in_tree=$(git -C "$ROOT" show "$commit:Cargo.toml" | sed -n '/^\[workspace.package\]/,/^\[/s/^version = "\(.*\)"/\1/p')
  [ "$in_tree" = "$version" ] || die "$TAG names a commit whose Cargo.toml says $in_tree: bump the version first"

  umask 077
  keydir=$(mktemp -d); key="$keydir/minisign.key"
  trap 'rm -rf "$keydir" "$pub"' EXIT
  if [ -n "${MINISIGN_SECRET_KEY_FILE:-}" ]; then cp "$MINISIGN_SECRET_KEY_FILE" "$key"
  elif [ -n "${MINISIGN_SECRET_KEY:-}" ]; then printf '%s\n' "$MINISIGN_SECRET_KEY" > "$key"
  elif [ -n "${MINISIGN_SECRET_KEY_B64:-}" ]; then printf '%s' "$MINISIGN_SECRET_KEY_B64" | base64 -d > "$key"
  else die "no signing key: set MINISIGN_SECRET_KEY_FILE, MINISIGN_SECRET_KEY or MINISIGN_SECRET_KEY_B64"; fi

  cd "$DIST"
  echo "== checking and signing"
  for a in $WANT; do
    [ -s "$a" ] && [ -s "$a.sha256" ] || die "missing $a or $a.sha256 in $DIST; not publishing an incomplete release"
    sha256sum -c "$a.sha256" >/dev/null || die "$a does not match its .sha256"
    printf '%s\n' "$MINISIGN_PASSWORD" | minisign -S -s "$key" -m "$a" \
      -t "timestamp:$(date +%s) version:$TAG file:$a" >/dev/null
    # Must verify against the public key committed at the tag: the one nodes have compiled in.
    minisign -V -p "$pub" -m "$a" >/dev/null || die "$a.minisig does not verify against minisign.pub"
    echo "  signed $a"
  done

  echo "== uploading to the draft release"
  if ! gh release view "$TAG" --repo "$REPO" >/dev/null 2>&1; then
    gh release create "$TAG" --repo "$REPO" --draft --verify-tag --title "$TAG" --generate-notes >/dev/null
  fi
  for a in $WANT; do
    gh release upload "$TAG" --repo "$REPO" "$a" "$a.sha256" "$a.minisig" --clobber
  done

  echo "== checking every asset, then publishing"
  have=$(gh release view "$TAG" --repo "$REPO" --json assets -q '.assets[].name')
  for a in $WANT; do
    for f in "$a" "$a.sha256" "$a.minisig"; do
      echo "$have" | grep -qx "$f" || die "missing asset $f on $TAG; not publishing"
    done
  done
  # Latest only when this tag is the highest published stable release (as release.yml).
  published=$(gh release list --repo "$REPO" --limit 300 --json tagName,isDraft,isPrerelease \
    -q '.[] | select(.isDraft == false and .isPrerelease == false) | .tagName' || true)
  highest=$( { printf '%s\n' "$published"; echo "$TAG"; } | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n 1 )
  if [ "$highest" = "$TAG" ]; then
    gh release edit "$TAG" --repo "$REPO" --draft=false --latest >/dev/null
  else
    echo "warning: $TAG is not the highest release ($highest); publishing it without moving Latest"
    gh release edit "$TAG" --repo "$REPO" --draft=false --latest=false >/dev/null
  fi
  for a in $WANT; do
    for f in "$a" "$a.minisig"; do
      code=$(curl -s -o /dev/null -w '%{http_code}' -L "https://github.com/$REPO/releases/download/$TAG/$f")
      [ "$code" = "200" ] || die "asset $f is not downloadable after publish (HTTP $code)"
    done
  done
  echo "published $TAG: https://github.com/$REPO/releases/tag/$TAG"
}

case "$cmd" in
  build) build ;;
  publish) publish ;;
  *) usage 2 ;;
esac
