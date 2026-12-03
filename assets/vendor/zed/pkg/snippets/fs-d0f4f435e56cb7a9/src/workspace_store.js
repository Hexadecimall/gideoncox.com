// Keep immutable file bodies as Blobs so opening a workspace only loads its directory.
const legacyKey = 'zed.browser.files.v1';
const database = await new Promise((resolve, reject) => {
    const open = indexedDB.open('zed-workspace-files', 1);
    open.onupgradeneeded = () => {
        open.result.createObjectStore('entries');
        open.result.createObjectStore('state');
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
});
database.onversionchange = () => database.close();

function completed(transaction) {
    return new Promise((resolve, reject) => {
        transaction.oncomplete = resolve;
        transaction.onabort = () => reject(transaction.error || new Error('Workspace transaction aborted.'));
    });
}

// PathBuf treats a directory with a trailing slash as the same path. IndexedDB
// compares literal keys, including the slash produced when renaming a directory.
function directoryKey(path) {
    return path.replace(/\/+$/, '') || '/';
}

function migrate(raw, entries, prefix, revision) {
    const tree = JSON.parse(raw);
    if (!tree || typeof tree !== 'object' || Array.isArray(tree)) throw new Error('Invalid saved workspace.');
    for (const [path, entry] of Object.entries(tree)) {
        const { modified = 0, content = null } = entry ?? {};
        if (!path.startsWith('/') || !entry || typeof entry !== 'object' || !Number.isSafeInteger(modified)
            || (content !== null && !(Array.isArray(content) && content.every(
                byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)))) {
            throw new Error('Could not read the saved workspace.');
        }
        const bytes = content === null ? null : fileBlob(Uint8Array.from(content));
        const target = directoryKey(prefix + path);
        entries.put([target, modified, bytes, revision], target);
    }
}

async function restore() {
    const legacy = localStorage.getItem(legacyKey);
    let digest;
    if (legacy !== null) {
        const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(legacy));
        digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
    }
    const tx = database.transaction(['entries', 'state'], 'readwrite');
    const done = completed(tx);
    const state = tx.objectStore('state');
    const entries = tx.objectStore('entries');
    // Issue the migration and restore requests directly in the success handler,
    // while the transaction is active on WebKit as well as Chromium.
    const lastImport = state.get('lastLegacyImport');
    const head = state.get('revision');
    let revision;
    let failure;
    let rows;
    head.onsuccess = () => {
        try {
            revision = head.result ?? 0;
            if (legacy !== null && digest !== lastImport.result) {
                // An older tab can still save its entire localStorage tree after
                // migration. Preserve that tree separately from newer edits.
                let prefix = '';
                if (head.result !== undefined) {
                    revision++;
                    prefix = '/home/web/Recovered workspace ' + crypto.randomUUID();
                    entries.put([prefix, Date.now(), null, revision], prefix);
                }
                migrate(legacy, entries, prefix, revision);
                state.put(digest, 'lastLegacyImport');
            }
            if (head.result !== revision) state.put(revision, 'revision');
            const read = entries.getAll();
            read.onsuccess = () => { rows = read.result; };
        } catch (error) {
            failure = error;
            tx.abort();
        }
    };
    try { await done; } catch (error) { throw failure || error; }
    if (legacy != null && localStorage.getItem(legacyKey) === legacy) localStorage.removeItem(legacyKey);
    return { revision, rows, versions: new Map(rows.map(([path, , , version]) => [path, version])) };
}

const workspace = await restore();
export function initialWorkspaceEntries() {
    const rows = workspace.rows;
    workspace.rows = [];
    return rows;
}

export function fileBlob(bytes) { return new Blob([bytes]); }
export function blobLength(blob) { return blob.size; }
export async function readFileBlob(blob) { return new Uint8Array(await blob.arrayBuffer()); }

export async function commitWorkspaceEntries(puts, deletes) {
    puts = puts.map(([path, modified, blob]) => [directoryKey(path), modified, blob]);
    deletes = deletes.map(directoryKey);
    const tx = database.transaction(['entries', 'state'], 'readwrite');
    const done = completed(tx);
    const state = tx.objectStore('state');
    const entries = tx.objectStore('entries');
    const head = state.get('revision');
    let failure;
    let revision;
    let stale;
    function abort(error) {
        failure = error;
        tx.abort();
    }
    function apply() {
        try {
            for (const [path, modified, blob] of puts) entries.put([path, modified, blob, revision], path);
            for (const path of deletes) entries.delete(path);
            state.put(revision, 'revision');
        } catch (error) { abort(error); }
    }
    head.onsuccess = () => {
        revision = head.result + 1;
        stale = head.result !== workspace.revision;
        if (!stale) return apply();

        // A second tab may edit an independent file. Changes to the same path,
        // its ancestors, or a subtree being renamed/removed must stay together.
        const touched = new Set([...puts.map(row => row[0]), ...deletes]);
        const ancestors = new Set();
        for (let path of touched) {
            while (path.lastIndexOf('/') > 0) {
                path = path.slice(0, path.lastIndexOf('/'));
                ancestors.add(path);
            }
        }
        const overlaps = path => {
            if (ancestors.has(path)) return true;
            while (!touched.has(path)) {
                const slash = path.lastIndexOf('/');
                if (slash <= 0) return touched.has('/');
                path = path.slice(0, slash);
            }
            return true;
        };
        const read = entries.getAll();
        read.onsuccess = () => {
            const current = new Map(read.result.map(([path, , , version]) => [path, version]));
            for (const path of new Set([...current.keys(), ...workspace.versions.keys()])) {
                if (current.get(path) !== workspace.versions.get(path) && overlaps(path)) {
                    abort(new Error('This file or directory changed in another tab. Reload before saving over it.'));
                    return;
                }
            }
            apply();
        };
    };
    try { await done; } catch (error) { throw failure || error; }
    // Retain the original view of other tabs' files until this tab reloads.
    if (!stale) workspace.revision = revision;
    for (const [path] of puts) workspace.versions.set(path, revision);
    for (const path of deletes) workspace.versions.delete(path);
}
