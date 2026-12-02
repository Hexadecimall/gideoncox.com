#!/usr/bin/env python3
"""Pack Rust source and target metadata used for browser analysis."""
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile


VERSION = "1.98.1"
TARGET = "wasm32-wasip1"
CRATES = (
    "alloc", "backtrace", "core", "panic_abort", "panic_unwind", "portable-simd",
    "proc_macro", "profiler_builtins", "std", "std_detect", "stdarch", "test", "unwind",
)


def rustc(*arguments):
    return subprocess.check_output(
        ["rustc", f"+{VERSION}", *arguments],
        text=True,
        env={**os.environ, "RUSTC_BOOTSTRAP": "1"},
    )


def add_file(archive, name, data):
    entry = tarfile.TarInfo(name)
    entry.size = len(data)
    archive.addfile(entry, io.BytesIO(data))



def main():
    output = Path(sys.argv[1])
    sysroot = Path(rustc("--print", "sysroot").strip()) / "lib/rustlib/src/rust/library"
    source = {}
    for crate in CRATES:
        for path in sorted((sysroot / crate).rglob("*")):
            if path.is_file() and path.suffix in (".rs", ".md"):
                key = path.relative_to(sysroot).as_posix()
                # Target-specific intrinsic implementations are large; keep the WASM implementation.
                arch_prefix = "stdarch/crates/core_arch/src/"
                if key.startswith(arch_prefix):
                    component = key.removeprefix(arch_prefix).split("/", 1)[0]
                    if component not in {"mod.rs", "wasm32", "macros.rs", "simd.rs"}:
                        continue
                source[key] = path.read_text(encoding="utf-8")
    # Older rust-analyzer releases discover std_detect at its former path.
    for key, value in list(source.items()):
        if key.startswith("std_detect/"):
            source[f"stdarch/crates/{key}"] = value
    info = {
        "version": rustc("--version"),
        "verboseVersion": re.sub(r"(?m)^host: .*", f"host: {TARGET}", rustc("-vV")),
        "cfg": rustc("--target", TARGET, "-O", "--print", "cfg"),
        "targetSpec": rustc("--target", TARGET, "-Z", "unstable-options", "--print", "target-spec-json"),
    }
    output.mkdir(parents=True, exist_ok=True)
    path = output / "sysroot.tar.gz"
    with path.open("wb") as compressed:
        with gzip.GzipFile(filename="", mode="wb", fileobj=compressed, compresslevel=9, mtime=0) as stream:
            with tarfile.open(fileobj=stream, mode="w|", format=tarfile.USTAR_FORMAT) as archive:
                add_file(archive, "toolchain.json", json.dumps(info).encode())
                for name, text in source.items():
                    add_file(archive, name, text.encode())
    compressed = path.read_bytes()
    size = int.from_bytes(compressed[-4:], "little")
    print(f"{len(source)} files, {size} archive bytes, SHA-256 {hashlib.sha256(compressed).hexdigest()}")


if __name__ == "__main__":
    main()
