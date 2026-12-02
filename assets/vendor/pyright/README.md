# Browser Pyright

`pyright.worker.js` is built from TypeFox/pyright revision
`64408a1d1e5b2a59abc562e2782a735c03146073` (1.1.299). The browser patch
registers the upstream Organize Imports and optional-annotation commands,
filters code actions by the requested kind, and attaches the optional-annotation
fix to the diagnostic for an incompatible `None` default.

Run `packaging/zed/build-browser-pyright.sh BUILD_DIRECTORY` to reproduce
the worker under `pyright-REVISION/packages/browser-pyright/dist/`.
The worker and its dependencies retain their accompanying license notices.

`typeshed-stdlib.json` maps absolute virtual paths to contents. It contains
the `.pyi` files and `VERSIONS` from `dist/typeshed-fallback/stdlib` in the
matching `pyright@1.1.299` npm package. The copied typeshed license is
`LICENSE-typeshed.txt`. Type stubs for third-party packages can be supplied
in a browser project.

The app loads these files from the site only when Python analysis starts.
The worker reads project source from Zed's browser filesystem and analyzes it
locally in the tab.
