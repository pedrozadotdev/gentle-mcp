#!/usr/bin/env bash
# Builds a deterministic, versioned npm-compatible tarball and SHA-256 checksum.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VERSION="$(node -p "JSON.parse(require('fs').readFileSync('package.json', 'utf8')).version")"
TAG="${RELEASE_TAG:-v$VERSION}"
EXPECTED_TAG="v$VERSION"
if [[ -n "${GITHUB_REF_NAME:-}" && "${GITHUB_REF_NAME}" != "$EXPECTED_TAG" ]]; then
  echo "release tag ${GITHUB_REF_NAME} does not match package version ${EXPECTED_TAG}" >&2
  exit 1
fi
if [[ "$TAG" != "$EXPECTED_TAG" ]]; then
  echo "release tag ${TAG} does not match package version ${EXPECTED_TAG}" >&2
  exit 1
fi

STAGING="$ROOT/.release-package"
rm -rf "$STAGING" "$ROOT/release"
mkdir -p "$STAGING/package" "$ROOT/release"
trap 'rm -rf "$STAGING"' EXIT

cp -R dist "$STAGING/package/dist"
cp package.json README.md CHANGELOG.md "$STAGING/package/"
cp -R examples docs "$STAGING/package/"
chmod +x "$STAGING/package/dist/index.js"

EPOCH="${SOURCE_DATE_EPOCH:-$(git show -s --format=%ct HEAD)}"
TARBALL="$ROOT/release/gentle-mcp-$VERSION.tgz"
tar --sort=name --mtime="@$EPOCH" --owner=0 --group=0 --numeric-owner --format=gnu \
  -C "$STAGING" -cf - package | gzip -n > "$TARBALL"
(
  cd "$ROOT/release"
  sha256sum "$(basename "$TARBALL")" > SHA256SUMS
)
echo "packed release/gentle-mcp-$VERSION.tgz"
