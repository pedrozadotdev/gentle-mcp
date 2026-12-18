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

if [[ ! -f dist/index.js ]]; then
  echo "dist/index.js is missing; run pnpm build before pnpm release:pack" >&2
  exit 1
fi
if [[ -n "$(find src -type f -newer dist/index.js -print -quit)" ]]; then
  echo "dist is stale (src has newer files); run pnpm build before pnpm release:pack" >&2
  exit 1
fi

STAGING="$ROOT/.release-package"
rm -rf "$STAGING" "$ROOT/release"
mkdir -p "$STAGING/package" "$ROOT/release"
trap 'rm -rf "$STAGING"' EXIT

cp package.json "$STAGING/package/"
PACKAGE_FILES="$(node -e "const p = require('./package.json'); console.log(p.files.join('\n'));")"
while IFS= read -r entry; do
  if [[ -z "$entry" ]]; then
    continue
  fi
  mkdir -p "$STAGING/package/$(dirname "$entry")"
  cp -R "$entry" "$STAGING/package/$entry"
done <<< "$PACKAGE_FILES"

find "$STAGING/package" -type d -exec chmod 0755 {} +
find "$STAGING/package" -type f -exec chmod 0644 {} +
chmod 0755 "$STAGING/package/dist/index.js"

EPOCH="${SOURCE_DATE_EPOCH:-$(git show -s --format=%ct HEAD)}"
TARBALL="$ROOT/release/gentle-mcp-$VERSION.tgz"
tar --sort=name --mtime="@$EPOCH" --owner=0 --group=0 --numeric-owner --format=gnu \
  -C "$STAGING" -cf - package | gzip -n > "$TARBALL"
(
  cd "$ROOT/release"
  sha256sum "$(basename "$TARBALL")" > SHA256SUMS
)
echo "packed release/gentle-mcp-$VERSION.tgz"
