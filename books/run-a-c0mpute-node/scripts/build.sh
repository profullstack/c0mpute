#!/usr/bin/env bash
# Builds the book from Markdown with pandoc into dist/:
#   HTML (single self-contained page), EPUB, and PDF (pandoc + WeasyPrint).
# Chapters are book/chapters/*.md, assembled in filename order.
# Same pipeline as the house book (profullstack/agentic-era-book).
#
#   bash scripts/build.sh            # build dist/
#   bash scripts/build.sh --publish  # and copy the files to apps/web/content/books/
#
# apps/web/content/books/ is read by the email-gated download route on
# c0mpute.com. It is not public/: nobody gets a file without a confirmed email.
set -euo pipefail
cd "$(dirname "$0")/.."

SLUG=run-a-c0mpute-node

# House style: no em dashes in the prose.
if grep -n $'—' book/chapters/*.md; then
  echo "em dash found in the chapters above" >&2
  exit 1
fi

mkdir -p dist
CHAPTERS=(book/chapters/*.md)
COMMON=(
  book/metadata.yaml "${CHAPTERS[@]}"
  --toc --toc-depth=1
  --resource-path=.:book:assets
  --syntax-highlighting=tango
)

echo "HTML"
pandoc "${COMMON[@]}" \
  --standalone --embed-resources \
  --template=styles/template.html \
  --css=styles/book.css \
  -o "dist/$SLUG.html"

echo "EPUB"
pandoc "${COMMON[@]}" \
  --split-level=1 \
  --css=styles/epub.css \
  --epub-cover-image=assets/cover.jpg \
  -o "dist/$SLUG.epub"

echo "PDF"
pandoc "${COMMON[@]}" \
  --template=styles/template.html \
  --css=styles/book.css \
  --css=styles/print.css \
  --variable=print \
  --pdf-engine=weasyprint \
  -o "dist/$SLUG.pdf"

if [[ ${1:-} == --publish ]]; then
  OUT=../../apps/web/content/books
  mkdir -p "$OUT" ../../apps/web/public/books
  cp "dist/$SLUG.pdf" "dist/$SLUG.epub" "dist/$SLUG.html" "$OUT/"
  # The cover is not gated: the landing page shows it.
  cp assets/cover.jpg "../../apps/web/public/books/$SLUG-cover.jpg"
fi

ls -lh dist
