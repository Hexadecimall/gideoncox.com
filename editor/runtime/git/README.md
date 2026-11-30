# Browser Git

The Git worker uses libgit2 1.9.4 compiled for WASI. Zed passes a repository snapshot to the worker and uses the returned Git objects, index, and refs for browser-stored projects. Git metadata is written back only after the requested operation succeeds.

Uncommit in a trusted browser-stored project moves the branch back to its parent and restores the commit message in the Git panel. The index and working files keep their contents. Zed asks for confirmation when a remote-tracking branch already contains the commit.

After the first successful use, the browser caches the compressed Git engine by its release hash. A warmed workspace can reopen and use the same engine offline.

Build with WASI SDK 29 and CMake. The build script verifies both source archives before applying the WASI port and compiling the command adapter.

```sh
packaging/zed/build-browser-git.sh /path/to/wasi-sdk /path/to/build-directory
```

Copy `zed-git.wasm.gz`, `manifest.json`, and the two license files to this directory. The manifest identifies the compressed module by SHA-256. Run `node --test tests/zed-browser-git.test.mjs` to check the packaged worker against a real Git repository fixture.

[libgit2 source](https://github.com/libgit2/libgit2/tree/v1.9.4) · [WASI port sources](https://github.com/petersalomonsen/wasm-git/tree/b629c73fb659780134a0ca12dbfbbfcac2bdb47f)
