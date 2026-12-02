# Python execution in Zed

The wrench and hammer in Zed's status bar runs the current Python buffer in an
Alacritty terminal tab. CPython 3.14 runs in a browser worker through WASI.
It reads from a temporary copy of the browser workspace, including the active
buffer's unsaved text. The run receives terminal input and streams its output
back to Zed. Ctrl-C ends the worker and Ctrl-D closes standard input.

In the Zed terminal, `python3` opens CPython’s interactive prompt. Use
`python3 -m package` to run a module or `python3 -c 'print(2 + 2)'` to
run a command. CPython parses its usual command-line flags and receives the
current terminal directory. The shell exposes the exit code in `$?`.

The runtime and standard library are cached by version after first use. There is no native connector or execution
server. The worker's WASI filesystem is in memory and changes last only for
that run. The runtime includes Python's portable standard library. Native
extensions, sockets, subprocesses and package installation are unavailable.
Browser cross-origin isolation enables blocking terminal input in the worker.

## Formatting

Zed's **editor: format** command formats the current Python buffer with Ruff.
Set Python's `format_on_save` to `"on"` in Zed settings to format on save.
Both actions use the nearest `.ruff.toml`, `ruff.toml`, or `pyproject.toml`
with a `[tool.ruff]` section. An explicit `extend` can reference another file
inside the opened project. Saved changes take effect on the next format.

Project styles control line length, indentation, quotes, line endings and
docstring formatting. With no project configuration, the editor supplies
indentation. The formatter loads on first use and caches its versioned runtime
for offline editing. File exclusions, per-file target versions, Python stub
layout and import organization remain outside the browser formatter.

The formatter comes from [Ruff 0.17.6](https://github.com/astral-sh/ruff/tree/0.17.6/crates/ruff_wasm)
and the corresponding [WebAssembly package](https://www.npmjs.com/package/@astral-sh/ruff-wasm-web/v/0.17.6).
The package's SHA-512 integrity value is
`/Pp6yrmV8oLg6cHkMEqYp0E3G+vbFF7lhSmYDMcKLddp2z3iV+y6gn2g4TsJ2+xOGgKR3wOAaOplfqjotmP1gg==`.
Copy `LICENSE` and `ruff_wasm.js` verbatim. In the WASM asset, replace each
CI build-root prefix with the same-length relative prefix `./ruff-build/`.

## Runtime source

- [CPython 3.14.10](https://www.python.org/downloads/release/python-31410/)
- [WASI SDK 24](https://github.com/WebAssembly/wasi-sdk/releases/tag/wasi-sdk-24)
- [WASI browser filesystem](https://github.com/bjorn3/browser_wasi_shim/tree/v0.4.2), also used by the Rust runtime

Apply `packaging/zed/python-wasi-startup.patch` to the CPython source with
`patch -p1` before building. The patch starts CPython in the terminal’s
working directory and sets its library home for isolated mode.

Build CPython using its `Tools/wasm/wasi` script and WASI SDK 24. Pass
`--without-ensurepip --disable-test-modules --prefix=/usr` to configure. Run
`llvm-strip --strip-all` on the WASI module before packaging it.

```sh
python3 packaging/zed/pack-python-runtime.py CPYTHON_SOURCE PYTHON_WASM editor/runtime/python
```
