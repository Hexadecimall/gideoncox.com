# Browser builds in Zed

Open a C, C++, Zig, or Rust source file. In the status bar, open **Run and Build** and
select **Build and Run WebAssembly**. Output, compiler errors, and exit status
appear in Zed's task terminal. Ctrl-click an underlined C or C++ source location
to open the reported line and column, including locations in project headers.
Ctrl-C stops the task and Ctrl-D closes stdin.
The menu continues to target the active editor while the task terminal is focused.

### Project tasks

Define repeatable commands in `.zed/tasks.json` and open **task: spawn** from
the command palette. **task: rerun** repeats the last task. Browser workspaces
use Ark for the default shell. The task runs in its configured working directory
with its task environment, and Zed displays the command's exit status. A task
can chain `python3`, `cargo`, and WASI programs with `&&`, `||`, or `;`.
Ark also uses their exit status in conditionals, loops, and shell functions.
This task runs Python’s unit tests.

```json
[
  { "label": "Run unit tests", "command": "python3", "args": ["-m", "unittest"] }
]
```

### C and C++ builds

Clang and LLD default to C17 and C++20 with the WASI SDK standard libraries. The
default build links source files from the active project, skipping conventional
output, vendor, and test directories. For projects with multiple entry points
or additional header directories, put an explicit source list in
`.zed/browser-build.json`:

```json
{
  "sources": ["src/main.cpp", "src/math.cpp"],
  "includeDirectories": ["src/headers"],
  "cStandard": "c23",
  "cppStandard": "c++23",
  "defines": ["FEATURE_ENABLED", "APP_NAME=\"Demo app\""],
  "libraries": {
    "wasi": ["lib/wasi/libmath.a"],
    "linux-x86_64-static": ["lib/linux/libmath.a"]
  },
  "args": ["convert", "--name", "two words"]
}
```

`cStandard` and `cppStandard` select Clang language standards, including GNU
dialects such as `gnu23` and `gnu++23`. `defines` supplies preprocessor macros
to each C or C++ source file. Write each one as a name or `NAME=value` without
the `-D` prefix. These options also apply to Linux cross-compilation targets.
On language server startup, clangd uses these options and `includeDirectories`
when the project has no `.clangd`, `compile_flags.txt`, or
`compile_commands.json`.

`libraries` takes project-relative static archives (`.a`) and object files
(`.o`) built for the selected target. Use `linux-x86_64` for the freestanding
target. List each library before its dependencies. Use `"linkCxx": true` when
a C entry point needs the C++ standard library through a linked dependency.
Explicit libraries count toward the 16 MB project snapshot budget. Selected source files, common header
extensions, and files under `include/` or `includeDirectories` take priority over
runtime data when the project reaches the snapshot limits.

After a successful C or C++ build, Zed can reuse compiled objects across runs
and reloads. Editing a header recompiles the sources that read it. Changing
compiler flags, the toolchain, the target, or the set of project files also
invalidates affected objects. Sources that emit warnings or read the clock
compile on every run. For WASI builds using the bundled libraries, Zed also
caches the linked program. Running it again uses the current arguments and
project files, even after reloading the editor. Native builds and projects
with explicit linker inputs run the linker each time. Objects and programs
share a 32 MiB browser cache. Builds also work without browser storage.

`args` supplies command-line arguments to the WASI program, one string per
argument. C, C++, Zig, and Rust support this field. A file with only `args` keeps the
default build inputs. Program output and its numeric exit code appear in the
task terminal, including exit code 0.

Use **Run and Build → Configure Build…** to open the project's configuration
from a C, C++, Zig, or Rust buffer. Save the configuration, switch back to the source
file, and select **Build and Run WebAssembly**. Each element of `args` arrives
as written, including spaces, empty strings, and non-ASCII characters.

For one run, select **Run and Build → Run WebAssembly with Arguments…** and
enter `convert --name "two words"`. The field splits quoted arguments and passes
them directly to the program. It also accepts a JSON array such as
`["convert", "--name", "two words"]`. This overrides the configured arguments for
that run. Submit an empty field to run without arguments. The task terminal shows
the program's return or exit status, or the build status if compilation fails.

**Cross-Compile → Linux x86-64 (Static)** downloads an ELF executable linked
with musl. C++ builds also link libc++ and its exception runtime. Run the file
on x86-64 Linux after making it executable. The Linux headers and libraries
download on demand. The task terminal reports the build exit code.

**Linux x86-64 (Freestanding)** uses `int main(void)` or a project-provided
`_start` and skips the system libraries. The WASI C++ target uses libc++ without
exceptions. Zig uses Zig 0.17.0's WebAssembly-hosted compiler and standard
library to build WASI executables.

The Rust browser task uses Cargo when the active file belongs to a package
with a `Cargo.toml`. Add public crates.io dependencies in `[dependencies]` as
usual. Cargo resolves the sparse index and checks each downloaded crate against
its checksum. The browser caches registry responses for reuse. Workspace
packages and local `path` dependencies also work. Rust build scripts run in the
crate directory with writable `OUT_DIR` and receive Cargo's environment. Generated files
and directives are available to the crate. The WASI host libraries download
on demand for build scripts and their build dependencies. To run a binary or an
executable example, open its entry file and choose Build and Run WebAssembly in Run and Build.
Running from a virtual workspace manifest uses its default members. A single
selected package can choose its binary with `default-run`.
When the Rust language server is running, build errors and warnings from Cargo
and standalone Rust files also appear
in Project Diagnostics. Type errors include the compiler’s expected and actual types when available. A compiler note on a declaration in another project file appears there as a hint. These locations clear as the affected source changes or after a clean build.
From a Rust buffer, open **task: spawn** to check the current package, check every target in the workspace, run the package tests, or run a binary. The Run task respects the Rust task variable `RUST_DEFAULT_PACKAGE_RUN`.

Run **Run and Build → Cargo Test** from a Rust file or manifest to run its
package tests. Click the run icon beside a Rust `#[test]` to run Cargo with that
test name as its filter. Output appears in Zed's task terminal.

From the terminal, `cargo test` uses the current package or the
workspace's default members. Use `cargo test --workspace` for all members or
`cargo test -p widget --test api -- --nocapture` for one integration target.
Cargo runs library and binary unit tests and integration tests in each package’s
directory. A failing suite returns Cargo’s exit code 101. Documentation tests
require a browser build of rustdoc and are currently unavailable.

Use **Run and Build → Cargo Bench** to benchmark the current Cargo package or
the default workspace members. In Browser Ark, `cargo bench --bench speed`
selects one benchmark and `cargo bench --no-run` just compiles it. Cargo
forwards arguments after `--` to the benchmark harness. Opening a benchmark's
entry file and choosing **Build and Run WebAssembly** runs that target alone.

Open an integration test file and choose **Build and Run WebAssembly** to run its
Cargo target. **Run WebAssembly with Arguments** accepts Rust test filters and
options such as `--exact`, `--ignored`, and `--nocapture`. The harness runs
each test in a fresh WebAssembly instance and reports the suite's exit code.

Create a binary with `cargo new hello`, or a library with `cargo new --lib widget`.
To make an existing directory a Rust package, open a terminal there and run
`cargo init`. Cargo recognizes existing Rust entry files, and adds new packages
to their parent workspace when applicable. New manifests default to edition
2021 for the bundled rustc 1.83. Use `--edition` to request another edition.
Packages are created without a version control repository.

Use `cargo info itoa@1.0.15` to inspect a crate before adding it. Cargo
prints the package description, license, Rust version and available features.
Add `--verbose` to see dependency details. Inside a workspace, Cargo can
inspect a local member or the dependency version selected by the lockfile.
Registry lookups also work outside a package. Use `cargo info --offline` with
a package name to inspect an already downloaded version.

In Zed's browser terminal, `cargo add itoa@1` adds a public dependency and
`cargo remove itoa` removes it. Both commands save the manifest and lockfile.
Preview either operation with `--dry-run` or `-n`. Cargo reports the proposed change and leaves both files untouched.
In a workspace, `cargo add -p client itoa@1` adds the dependency to the
`client` package from any member directory. Use `cargo remove -p client itoa` to remove it.
When Cargo removes the last member using an inherited dependency, it updates
the workspace manifest as well.
Dependency edits load Cargo on demand. The compiler and Rust standard library
download when Cargo needs to compile code.
Use `cargo add --path ../widget` to link a crate in the open project. Paths
are relative to the terminal’s current directory. For example,
`cargo add --dev --path ../widget --rename fixture -F test-utils` adds a
dev dependency with a feature enabled. Remove it with `cargo remove --dev fixture`.
Use `cargo generate-lockfile` to resolve dependency versions into the workspace’s
`Cargo.lock` without downloading crate archives or compiling the project.
Use `cargo fetch` to download the workspace dependencies without building them.
Use `cargo fetch --locked` to require the versions already in Cargo.lock.
Run a build online once to cache the Rust compiler and standard library.
Afterward, `cargo build --offline` resolves crates from the versions already
downloaded on this device. Use `cargo run --frozen` to also require an
up-to-date lockfile. Cargo verifies the cached archives before unpacking them.
Use `cargo update` to refresh the workspace lockfile within the version requirements
in Cargo.toml. Use `cargo update -p itoa --precise 1.0.15` to select a
version, or `cargo update --dry-run` to preview changes.
Use `cargo metadata --format-version 1` to inspect package IDs, target paths,
enabled features, and the resolved dependency graph. Use `--no-deps` for
workspace packages only. Local paths match the editor. From a member directory,
`cargo locate-project --message-format plain` prints that member’s manifest path.
Add `--workspace` to print the root manifest. With a resolved lockfile,
`cargo pkgid -p widget` prints the dependency’s full package ID.

From anywhere in the open project, select a manifest with
`cargo build --manifest-path crates/app/Cargo.toml`. The same option works with
run, test, check, Clippy, and dependency commands. For example,
`cargo add --manifest-path crates/app/Cargo.toml --path libs/widget` adds the
library relative to the terminal directory. Programs launched with `cargo run`
keep that directory and receive arguments following `--`.

Cargo reads `.cargo/config.toml` from the working directory and its ancestors
inside the open folder. This also applies when `--manifest-path` selects a
different package. A project can point to a relative vendor directory, set
`net.offline = true` to reuse downloaded crates, or override settings for one
command with `--config`. Use the current `config.toml` filename. The bundled
WASI Cargo skips the deprecated extensionless filename.

Run `cargo tree` to see the dependency graph for the browser's WASI target.
Cargo's default tree uses the version and target information recorded from the
shipped WASI rustc. Other target queries run rustc on demand. After updating
the Rust toolchain, regenerate the records with
`node packaging/zed/pack-cargo-queries.mjs`. Pass `--check` to compare the
packaged records with fresh compiler output.
Use `cargo tree -e features -i widget` to trace which packages enabled a
feature on `widget`, or `cargo tree --target all` to include other platforms.
Use `cargo check --workspace --all-targets` to type-check the workspace, or
`cargo build -p widget --features tracing` to build one package with a feature enabled.
Pass `--keep-going` to Cargo Build, Check, or Clippy in the terminal to collect diagnostics
from independent workspace members after a compilation error.
Use `cargo rustc --bin app -- --cfg tracing` to pass a flag to the selected
target. To inspect its compiler output, run
`cargo rustc --bin app -- --emit=asm,llvm-ir` and open the generated files under
`target/wasm32-wasip1/debug/deps/`. An explicit output such as
`--emit=llvm-ir=inspect.ll` uses rustc's working directory. Use
`cargo rustc --print cfg` to see the target configuration.

Both `cargo build` and **Run and Build → Cargo Build** save workspace binaries
and libraries under `target/wasm32-wasip1/` in the workspace root.
The terminal prints the saved paths. For example, a debug binary named `app`
lands in `target/wasm32-wasip1/debug/app.wasm`. With `cargo build --release`,
the binary lands in the sibling `release/` directory. Builds in a mounted
folder write those files back to disk. From the workspace root, run
`./target/wasm32-wasip1/debug/app.wasm "two words"` in Browser Ark to execute
the saved binary. It reads standard input and project files from the terminal's
working directory. Use `echo $?` to inspect the exit code. File changes made
inside the running WASI program last for that invocation.
Run `cargo build`, `cargo clippy`, or
`cargo run -- "two words"` from a package directory or one of its subdirectories.
Cargo run selects packages, binaries, examples, profiles, and features using Cargo's
own options. For example, `cargo run --locked -p app --example demo -- "two words"`
uses the existing lockfile and passes one argument to the example. The program
runs from the terminal's current directory.
The terminal uses the nearest manifest and sets `$?` to the task's exit code.
Edit dependencies with **Run and Build → Open or Create Cargo.toml**.

Standalone Rust files use rustc 1.83 and the matching WASI standard library.
**Run and Build → Run Clippy** checks the active Rust file or its Cargo package.
In Browser Ark, `cargo clippy --workspace --all-targets -- -D warnings` checks
every member and treats warnings as errors. Use `-p name` to check one member.
Clippy uses `.clippy.toml` or `clippy.toml` and honors `[lints.clippy]` in Cargo
manifests. Its warnings and errors appear in Project Diagnostics when the Rust
language server is enabled. The driver downloads on first use.
Compiler suggestions marked machine-applicable appear in Zed’s Quick Fix menu.
Each file in a suggested edit must still match the checked source.

To check on save, set `check.command` to `clippy` in the Rust Analyzer
initialization options in `settings.json`. The browser passes the workspace, target,
feature, and extra argument settings to Cargo. For example, this also checks integration
tests and reports Clippy warnings as errors.

```json
{
  "lsp": {
    "rust-analyzer": {
      "initialization_options": {
        "check": {
          "command": "clippy",
          "allTargets": true,
          "extraArgs": ["--", "-D", "warnings"]
        }
      }
    }
  }
}
```

Git and private registries, procedural macros, and build scripts
that launch external tools are pending. Registry resolution uses the project's
saved `Cargo.lock` when present. The editor writes Cargo’s updated lockfile to the workspace. The editor uses
[rustfmt](../rust/README.md) for formatting.

Builds run in a browser worker with a temporary project snapshot. The active
buffer's unsaved text is included. Save changes in other buffers before a run.
WASI programs can read the snapshot and use terminal I/O. Writes affect the
temporary filesystem. Tools download on first use, with versioned assets
reused through browser Cache Storage.

## Build inputs

- [Clang and LLD source](https://github.com/YoWASP/llvm-project/tree/97196c8eeb1d495fa43bb8af2fb26af5ef5b89fb)
- [WASI SDK 29](https://github.com/WebAssembly/wasi-sdk/releases/tag/wasi-sdk-29), including [wasi-libc](https://github.com/WebAssembly/wasi-libc/tree/ac020b86fd44bafe60aa4fa12f407d16e3731329) and [LLVM runtime libraries](https://github.com/llvm/llvm-project/tree/222fc11f2b8f25f6a0f4976272ef1bb7bf49521d)
- [Zig source](https://codeberg.org/ziglang/zig/src/commit/7647adab80dd088f4de3610fd245915a912eb6ad) and [Zigtools browser build](https://github.com/zigtools/playground/blob/60baeb6b2bba8686adb8557d9484688ff9106862/build.zig)
- [Zig 0.17.0 Linux sysroot source](https://ziglang.org/download/0.17.0/zig-0.17.0.tar.xz). The source tree includes musl, libc++, libc++abi, libunwind, and their headers and licenses.
- [WASI-hosted Rust release](https://github.com/oligamiq/rust_wasm/releases/tag/v0.2.1-release) and [corresponding Rust source](https://github.com/oligamiq/rust/tree/cf327c2068549194a29160499c2ecafa9061e46e)
- Clippy is built from that Rust revision with the [WASI configuration lookup patch](../../../packaging/zed/clippy-browser.patch), [LLVM from the fork's pinned revision](https://github.com/YoWASP/llvm-project/tree/69bd8547e9cc1268ca41339c98b2b17d13d69be3), and WASI SDK 29. Clippy's [MIT](LICENSE-MIT-clippy) and [Apache 2.0](LICENSE-APACHE-clippy) licenses are bundled here.
- [WASI Cargo source](https://github.com/oligamiq/cargo/tree/eb6c32a4a364d83946a36adbec3b4d2ee863a669), [filetime 0.2.27](https://crates.io/crates/filetime/0.2.27), and the [browser build patch](../../../packaging/zed/cargo-browser.patch)

Build Clang and LLD with matching native LLVM 22 table generators and the WASI
SDK. Obtain `zig.wasm`, `compiler_rt.o`, and the `lib/std` archive from the Zigtools
browser build. Extract its archive into `ZIG_ARTIFACTS/sdk` before packaging.

```sh
packaging/zed/build-browser-llvm.sh LLVM_SOURCE WASI_SDK NATIVE_LLVM_BIN LLVM_BUILD
python3 packaging/zed/pack-browser-compilers.py LLVM_BUILD WASI_SDK ZIG_ARTIFACTS editor/runtime/compiler
python3 packaging/zed/pack-browser-rustc.py rustc_opt.wasm.tar.gz wasm32-wasip1.tar.gz editor/runtime/compiler \
  --host-libraries wasm32-wasip1-threads.tar.gz --wasi-sdk WASI_SDK
node packaging/zed/build-browser-libtest.mjs RUST_SOURCE editor/runtime/compiler
sh packaging/zed/build-browser-cargo.sh WASI_SDK SCRATCH editor/runtime/compiler
sh packaging/zed/build-browser-clippy.sh RUST_SOURCE WASI_SDK NATIVE_LLVM_CONFIG editor/runtime/compiler
```

For libtest, use the pinned Rust source listed above. Only the Cargo test harness loads the additional library.

For Clippy, use a fresh checkout or source archive of the pinned Rust fork with
its Cargo, LLVM, backtrace, and stdarch submodules populated. `NATIVE_LLVM_CONFIG`
comes from a native LLVM build of the same LLVM revision with the AArch64,
WebAssembly, and X86 targets enabled.

To prepare the static Linux target, use Zig 0.17.0 and LLVM 22's `llvm-strip`.
Run the two commands from the same directory so the packer can resolve paths
in Zig's linker trace.

```sh
printf '#include <iostream>\nint main() { std::cout << 7; }\n' > probe.cpp
ZIG_VERBOSE_LINK=1 zig c++ -target x86_64-linux-musl -static -O2 probe.cpp -o probe 2> zig-link.log
python3 packaging/zed/pack-linux-sysroot.py zig-0.17.0.tar.xz zig-link.log LLVM_BIN/llvm-strip editor/runtime/compiler
```
