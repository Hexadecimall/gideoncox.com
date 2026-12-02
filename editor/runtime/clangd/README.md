# clangd for the browser

The clangd 21.1.0 WebAssembly build and Emscripten loader come from the
[clangd-in-browser deployment](https://github.com/guyutongxue/clangd-in-browser/actions/runs/20614515265)
for revision [4acd71dec642](https://github.com/guyutongxue/clangd-in-browser/tree/4acd71dec6428906271e922f119d794344e0d35e).
The pinned source includes the [build script](https://github.com/guyutongxue/clangd-in-browser/blob/4acd71dec6428906271e922f119d794344e0d35e/build.sh)
and [clangd transport patch](https://github.com/guyutongxue/clangd-in-browser/blob/4acd71dec6428906271e922f119d794344e0d35e/wait_stdin.patch).
It builds [LLVM 21.1.0](https://github.com/llvm/llvm-project/tree/llvmorg-21.1.0)
with [Emscripten 4.0.22](https://github.com/emscripten-core/emscripten/tree/4.0.22)
and packages headers from [WASI SDK 29](https://github.com/WebAssembly/wasi-sdk/tree/wasi-sdk-29).

The deployed inputs are available as
[clangd.js](https://clangd.guyutongxue.site/wasm/clangd.js) and
[clangd.wasm](https://clangd.guyutongxue.site/wasm/clangd.wasm). Prepare those files
with the checked-in patcher to verify their hashes, limit the thread pool and
initial memory, and gzip the executable for static hosting.

```sh
python3 packaging/zed/patch-clangd.py INPUT_DIRECTORY editor/runtime/clangd
```

The workspace downloads and compiles clangd on demand, then shares the compiled
module with each C/C++ language server worker in the page. When browser storage
is available, it saves the compressed binary before compilation. Subsequent
visits can start clangd offline from that exact build. Each worker starts with
144 MiB of shared memory for its own threads. Its heap can grow to 1 GiB. If
the browser rejects that reservation, the worker tries smaller growth limits
down to 192 MiB. It uses WASI headers for fallback analysis when the project
has no compile database. For projects without their own Clang configuration,
clangd reads the browser build’s language standards, macros, and include paths.
Zed watches these settings while the server runs. When the generated flags change, clangd reparses its open drafts
after its five-second configuration cache expires.

A worker receives a project
snapshot of at most 16 MiB, with a 2 MiB limit per file. The editor checks file sizes before copying contents into the snapshot
and stops walking a selected folder once the snapshot is full. It mirrors saved file
changes during the session. Before formatting a document or selection, the
worker receives the current `.clang-format` and `_clang-format` files from the
document’s directory up to the project root. Removing a nested style restores
the enclosing style.

Go to Definition and Go to Declaration can open the bundled C and C++ headers.
Clangd maps SDK locations to a versioned read-only worktree. Zed reads header
contents from the running worker and caches opened headers for later sessions.
