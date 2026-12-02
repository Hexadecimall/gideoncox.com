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

## Python code actions

Use **editor: organize imports** to sort the active file's imports with Pyright.
For a parameter such as `count: int = None`, open code actions on the reported
default value and choose **Add "Optional" to Type Annotation**. Pyright updates
the annotation and supplies the typing import in the same edit.

## Formatting

Zed's **editor: format** command formats the current Python buffer with Ruff.
Use **editor: format selections** to format selected statements. Ruff can expand
a partial selection to its enclosing expression or statement.
Set Python's `format_on_save` to `"on"` in Zed settings to format on save.
These actions use the nearest `.ruff.toml`, `ruff.toml`, or `pyproject.toml`
with a `[tool.ruff]` section. An explicit `extend` can reference another file
inside the opened project. Saved changes take effect on the next format.

Project styles control line length, indentation, quotes, line endings and
docstring formatting. With no project configuration, the editor supplies
indentation. The formatter loads on first use and caches its versioned runtime
for offline editing. Ruff checks global and formatter exclusions before parsing
the file. It formats Python stubs using their filename and resolves the Python
target from project settings, per-file overrides and `project.requires-python`.

The worker uses [Ruff 0.17.6](https://github.com/astral-sh/ruff/tree/0.17.6/crates/ruff_wasm).
To rebuild, run `packaging/zed/build-browser-ruff.sh BUILD_DIRECTORY` with
Rust 1.98.1, the `wasm32-unknown-unknown` target and wasm-bindgen CLI 0.2.123.
The script verifies the upstream source, applies the browser entry point and
writes the JS and WASM files under `BUILD_DIRECTORY/pkg/`.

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
