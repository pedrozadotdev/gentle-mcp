#!/usr/bin/env bash
# Creates or updates a GitHub Release, idempotently uploading release assets.
set -euo pipefail

TAG="${1:-${RELEASE_TAG:-}}"
NOTES="${2:-${RELEASE_NOTES_FILE:-release-notes.md}}"
RELEASE_DIR="${RELEASE_DIR:-release}"

if [[ -z "$TAG" ]]; then
  echo "usage: publish-release.sh <tag> [notes-file]" >&2
  exit 2
fi
if [[ ! -f "$NOTES" ]]; then
  echo "release notes file not found: $NOTES" >&2
  exit 1
fi

shopt -s nullglob
TGZS=("$RELEASE_DIR"/gentle-mcp-*.tgz)
ASSETS=("${TGZS[@]}" "$RELEASE_DIR/SHA256SUMS")
if (( ${#TGZS[@]} != 1 )); then
  echo "expected exactly one $RELEASE_DIR/gentle-mcp-*.tgz artifact, found ${#TGZS[@]}" >&2
  exit 1
fi
if [[ ! -f "$RELEASE_DIR/SHA256SUMS" ]]; then
  echo "missing checksum file: $RELEASE_DIR/SHA256SUMS" >&2
  exit 1
fi

if gh release view "$TAG" >/dev/null 2>&1; then
  gh release upload "$TAG" "${ASSETS[@]}" --clobber
  gh release edit "$TAG" --notes-file "$NOTES"
else
  gh release create "$TAG" "${ASSETS[@]}" --title "$TAG" --notes-file "$NOTES"
fi
echo "published release $TAG"
