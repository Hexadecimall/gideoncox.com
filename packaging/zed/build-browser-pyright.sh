#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
  echo 'Usage: build-browser-pyright.sh BUILD_DIRECTORY' >&2
  exit 2
fi
patch_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
mkdir -p "$1"
cd "$1"
revision=64408a1d1e5b2a59abc562e2782a735c03146073
archive="pyright-$revision.tar.gz"
if [ ! -f "$archive" ]; then
  curl -fsSL --retry 2 "https://codeload.github.com/TypeFox/pyright/tar.gz/$revision" -o "$archive.part"
  mv "$archive.part" "$archive"
fi
echo "2d2a1e840320c2c1220a1c510befc23f9bfb0a2d98ff78b3024e568c9c6e9f8b  $archive" | shasum -a 256 -c -
tar -xzf "$archive"
cd "pyright-$revision"
patch -p1 < "$patch_dir/browser-pyright-actions.patch"
for package in pyright-internal browser-pyright; do
  (cd "packages/$package" && npm ci --ignore-scripts --no-audit --no-fund)
done
cd packages/browser-pyright
# The pinned webpack uses an older content hash for its module IDs.
NODE_OPTIONS=--openssl-legacy-provider NODE_PATH="$PWD/node_modules:$PWD/../pyright-internal/node_modules" \
  ./node_modules/.bin/webpack --mode production
