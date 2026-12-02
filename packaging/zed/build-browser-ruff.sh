#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
  echo 'Usage: build-browser-ruff.sh BUILD_DIRECTORY' >&2
  exit 2
fi
patch_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
mkdir -p "$1"
cd "$1"
build=$(pwd)
version=0.17.6
[ "$(wasm-bindgen --version)" = 'wasm-bindgen 0.2.123' ] || { echo 'Expected wasm-bindgen 0.2.123' >&2; exit 1; }
archive="ruff-$version.tar.gz"
if [ ! -f "$archive" ]; then
  curl -fsSL --retry 2 "https://codeload.github.com/astral-sh/ruff/tar.gz/refs/tags/$version" -o "$archive.part"
  mv "$archive.part" "$archive"
fi
echo "2c7f6831696e0c8653829d8a6ceb02b97ec2d00673385a7931c52471a5fe30a0  $archive" | shasum -a 256 -c -
tar -xzf "$archive"
cd "ruff-$version"
patch -p1 < "$patch_dir/browser-ruff-project.patch"
export CARGO_TARGET_DIR="$build/target" CARGO_INCREMENTAL=0
export CARGO_PROFILE_RELEASE_LTO=thin CARGO_PROFILE_RELEASE_OPT_LEVEL=s CARGO_PROFILE_RELEASE_DEBUG=0
# Cargo separates encoded flags with a unit separator, preserving paths with spaces.
separator=$(printf '\037')
export CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$HOME=build${separator}--remap-path-prefix=$PWD=ruff"
rustup run 1.98.1 cargo build --locked --release --target wasm32-unknown-unknown -p ruff_wasm -j "${CARGO_BUILD_JOBS:-4}"
wasm-bindgen --target web --no-typescript --out-dir "$build/pkg" "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/ruff_wasm.wasm"
