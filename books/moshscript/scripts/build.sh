#!/usr/bin/env bash
# Builds the moshscript book from Markdown into dist/:
#   HTML (one self-contained page with a linked contents), EPUB, PDF (pandoc +
#   WeasyPrint), Markdown (one file, and one file per chapter in a .zip) and
#   plain text. Same pipeline as the house books (run-a-c0mpute-node,
#   profullstack/agentic-era-book).
#
#   python3 scripts/run-examples.py   # run every example for real first
#   bash scripts/build.sh             # build dist/
#   bash scripts/build.sh --publish   # and copy the files where the sites read them
#
# Chapters are book/chapters/*.md in filename order. {{example NAME}} markers
# pull in examples/NAME.mosh and its recorded output (scripts/expand.py).
# apps/web/content/books/ is read by the email-gated download route on
# c0mpute.com; it is not public/. The public preview (introduction and the
# sample chapter) is written to dist/preview/ for moshscript.com.
set -euo pipefail
cd "$(dirname "$0")/.."

SLUG=moshscript
PANDOC=(pandoc)
command -v mise >/dev/null && PANDOC=(mise exec pandoc@3.11 -- pandoc)

# House style: no em dashes in the prose or the examples.
if grep -n $'—' book/chapters/*.md examples/*.mosh; then
  echo "em dash found above" >&2
  exit 1
fi

rm -rf build dist
mkdir -p build dist/preview
python3 scripts/expand.py
CHAPTERS=(build/chapters/*.md)
COMMON=(
  --from=markdown-tex_math_dollars-smart book/metadata.yaml "${CHAPTERS[@]}"
  --toc --toc-depth=1
  --resource-path=.:book:assets
  --syntax-highlighting=tango
)

echo "HTML"
"${PANDOC[@]}" "${COMMON[@]}" \
  --standalone --embed-resources \
  --template=styles/template.html \
  --css=styles/book.css \
  -o "dist/$SLUG.html"

echo "EPUB"
"${PANDOC[@]}" "${COMMON[@]}" \
  --split-level=1 \
  --css=styles/epub.css \
  --epub-cover-image=assets/cover.jpg \
  -o "dist/$SLUG.epub"

echo "PDF"
"${PANDOC[@]}" "${COMMON[@]}" \
  --template=styles/template.html \
  --css=styles/book.css \
  --css=styles/print.css \
  --variable=print \
  --pdf-engine=weasyprint \
  -o "dist/$SLUG.pdf"

echo "Markdown"
# One file: the expanded chapters behind the metadata block, as GitHub-flavored Markdown.
"${PANDOC[@]}" --from=markdown-tex_math_dollars-smart book/metadata.yaml "${CHAPTERS[@]}" --standalone --toc --toc-depth=1 -t gfm -o "dist/$SLUG.md"
# One file per chapter, zipped.
mkdir -p "build/$SLUG-chapters"
for c in "${CHAPTERS[@]}"; do
  "${PANDOC[@]}" --from=markdown-tex_math_dollars-smart "$c" -t gfm -o "build/$SLUG-chapters/$(basename "$c")"
done
cp ../../LICENSE "build/$SLUG-chapters/LICENSE-CODE" 2>/dev/null || true
printf '%s\n' "moshscript: the definitive guide. One Markdown file per chapter, in reading order." \
  "Text (c) 2026 Profullstack, Inc., CC BY-SA 4.0. Example code: MIT." \
  "Gated copy from https://moshscript.com/book" > "build/$SLUG-chapters/README.txt"
(cd build && zip -qr "../dist/$SLUG.zip" "$SLUG-chapters")

echo "Plain text"
"${PANDOC[@]}" --from=markdown-tex_math_dollars-smart book/metadata.yaml "${CHAPTERS[@]}" --standalone -t plain --columns=78 -o "dist/$SLUG.txt"

echo "Preview"
# The public part on moshscript.com: the introduction and the sample chapter, as HTML fragments.
"${PANDOC[@]}" --from=markdown-tex_math_dollars-smart build/chapters/01-*.md --syntax-highlighting=tango -o dist/preview/intro.html
"${PANDOC[@]}" --from=markdown-tex_math_dollars-smart build/chapters/05-*.md --syntax-highlighting=tango -o dist/preview/sample.html

if grep -c $'—' "dist/$SLUG.md" >/dev/null; then
  echo "note: em dashes in dist/$SLUG.md come from recorded program output only:" >&2
  grep -n $'—' "dist/$SLUG.md" | head -5 >&2
fi

if [[ ${1:-} == --publish ]]; then
  OUT=../../apps/web/content/books
  mkdir -p "$OUT" ../../apps/web/public/books
  for f in pdf epub html md zip txt; do cp "dist/$SLUG.$f" "$OUT/"; done
  # The cover is not gated: the landing pages show it.
  cp assets/cover.jpg "../../apps/web/public/books/$SLUG-cover.jpg"
fi

ls -lh dist dist/preview
