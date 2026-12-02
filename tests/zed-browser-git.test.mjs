import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { BrowserGit } from '../assets/js/zed/browser-git.js';
import { LocalFolders } from '../assets/js/zed/local-folders.js';

const worker = new URL('../editor/runtime/git/worker.js', import.meta.url);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function folderFixture(entries, reads) {
  function directory(name) {
    const children = new Map();
    function handle(child, kind) {
      if (!children.has(child)) throw new DOMException('Missing entry', 'NotFoundError');
      const entry = children.get(child);
      if (entry.kind !== kind) throw new DOMException('Wrong entry type', 'TypeMismatchError');
      return entry;
    }
    return {
      kind: 'directory', name, children,
      async isSameEntry(other) { return this === other; },
      async getFileHandle(child) { return handle(child, 'file'); },
      async getDirectoryHandle(child) { return handle(child, 'directory'); },
      async *values() { yield* children.values(); },
    };
  }
  const root = directory('history-fixture');
  for (const [path, content] of entries) {
    const parts = path.split('/');
    const name = parts.pop();
    const parent = parts.reduce((current, part) => {
      if (!current.children.has(part)) current.children.set(part, directory(part));
      return current.children.get(part);
    }, root);
    if (content === null) {
      if (!parent.children.has(name)) parent.children.set(name, directory(name));
    } else {
      parent.children.set(name, {
        kind: 'file', name,
        async getFile() { reads.push(path); return new Blob([content]); },
      });
    }
  }
  return root;
}

test('the browser Git worker can reopen a repository and preserve its real Git index and objects', async t => {
  const endpoint = new EventTarget();
  t.mock.method(globalThis, 'fetch', async url => {
    const asset = new URL(url);
    const version = asset.searchParams.get('v');
    asset.search = '';
    const bytes = await readFile(asset);
    if (version) assert.equal(createHash('sha256').update(bytes).digest('hex'), version);
    return new Response(bytes);
  });
  globalThis.self = endpoint;
  t.after(() => { delete globalThis.self; delete globalThis.postMessage; });
  await import(worker);

  let id = 0;
  async function run(entries, operations, input = null) {
    const request = ++id;
    const result = new Promise((resolve, reject) => {
      globalThis.postMessage = (message, transfer) => {
        assert.equal(message.id, request);
        if (message.error) reject(new Error(message.error));
        else resolve(structuredClone(message, { transfer }));
      };
    });
    endpoint.dispatchEvent(new MessageEvent('message', { data: { id: request, entries, operations, input } }));
    return result;
  }

  const path = 'source/space name 雪.txt';
  const tracked = [path, encoder.encode('one\n')];
  const ignored = ['.gitignore', encoder.encode('ignored.txt\n')];
  const scratch = ['ignored.txt', encoder.encode('keep out\n')];
  const identity = ['Test Author', 'author@example.invalid'];
  const initial = await run([tracked, ignored, scratch], [
    ['init', 'main'], ['head'], ['status'], ['stage', path], ['stage', '.gitignore'],
    ['read-index', path], ['read-head', path], ['commit', ...identity, 'Initial commit'],
  ]);
  const outputs = initial.results.map(bytes => bytes === null ? null : decoder.decode(bytes));
  assert.equal(outputs[1], 'refs/heads/main\0\0');
  assert.match(outputs[2], /128\0source\/space name 雪\.txt\0\0/);
  assert.doesNotMatch(outputs[2], /ignored\.txt/);
  assert.equal(outputs[5], 'one\n');
  assert.equal(outputs[6], null);
  const initialSha = outputs[7].slice(0, -1);
  assert.match(initialSha, /^[a-f0-9]{40}$/);

  await t.test('bulk index changes share an engine and preserve intervening reads', async batch => {
    const files = Array.from({ length: 96 }, (_, i) => [`files/item ${i}.txt`, encoder.encode(String(i))]);
    const commands = files.map(([name]) => ['stage', name]);
    const instantiate = batch.mock.method(WebAssembly, 'instantiate');
    const staged = await run([...initial.metadata, ...files], commands);
    assert.equal(instantiate.mock.callCount(), 1);
    assert.equal(staged.results.length, files.length);
    assert.ok(staged.results.every(result => result instanceof Uint8Array && !result.length));

    const repeated = Array.from({ length: 257 }, () => ['unstage', files[0][0]]);
    const acrossBatches = await run(staged.metadata, [...repeated, ['read-index', files[0][0]]]);
    assert.equal(instantiate.mock.callCount(), 4);
    assert.equal(acrossBatches.results.length, repeated.length + 1);
    assert.equal(acrossBatches.results.at(-1), null);

    const changed = await run(staged.metadata, [
      ['stage-deletion', path], ['unstage', files[0][0]], ['read-index', path],
      ['unstage', path], ['read-index', path], ['read-index', files[0][0]], ['read-index', files[95][0]],
    ]);
    assert.deepEqual(changed.results.map(bytes => bytes && decoder.decode(bytes)), ['', '', null, '', 'one\n', null, '95']);

    for (const invalid of [['stage', '.git/index'], ['unstage', '../escape'], ['stage', path, 'extra']]) {
      await assert.rejects(run(staged.metadata, [['unstage', files[0][0]], invalid]), /Invalid Git arguments/);
    }
    await assert.rejects(run(staged.metadata, [['unstage', files[0][0]], ['stage', 'missing.txt']]));
    const intact = await run(staged.metadata, [['read-index', files[0][0]]]);
    assert.equal(decoder.decode(intact.results[0]), '0');
  });

  async function defaultBranches(entries) {
    const result = await run(entries, [['default-branch', 'false'], ['default-branch', 'true']]);
    assert.equal(result.metadata, null);
    return result.results.map(bytes => decoder.decode(bytes).replace(/\0$/, ''));
  }
  const ref = name => ['.git/' + name, encoder.encode(initialSha + '\n')];
  const symbolic = (name, target) => ['.git/' + name, encoder.encode('ref: ' + target + '\n')];
  const originHead = symbolic('refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  const upstreamHead = symbolic('refs/remotes/upstream/HEAD', 'refs/remotes/upstream/release/stable');
  const originRefs = [originHead, ref('refs/remotes/origin/trunk')];
  assert.deepEqual(await defaultBranches(initial.metadata), ['main', 'main']);
  assert.deepEqual(await defaultBranches([...initial.metadata, ...originRefs]), ['trunk', 'origin/trunk']);
  assert.deepEqual(await defaultBranches([...initial.metadata, ...originRefs, upstreamHead]), ['trunk', 'origin/trunk']);
  assert.deepEqual(await defaultBranches([...initial.metadata, ...originRefs, upstreamHead,
    ['.git/packed-refs', encoder.encode(initialSha + ' refs/remotes/upstream/release/stable\n')],
  ]), ['release/stable', 'upstream/release/stable']);

  const configuredDefault = initial.metadata.map(([name, bytes]) => [name, name === '.git/config'
    ? encoder.encode(decoder.decode(bytes) + '\n[init]\n  defaultBranch = stable\n') : bytes]);
  assert.deepEqual(await defaultBranches(configuredDefault), ['main', 'main']);
  assert.deepEqual(await defaultBranches([...configuredDefault, ref('refs/heads/stable')]), ['stable', 'stable']);
  const unborn = (await run([], [['init', 'topic']])).metadata;
  assert.deepEqual(await defaultBranches(unborn), ['', '']);
  assert.deepEqual(await defaultBranches([...unborn, ref('refs/heads/master')]), ['master', 'master']);

  const committer = 'Release Editor <editor@example.invalid>';
  const withCommitter = initial.metadata.map(([name, bytes]) => [name, name === '.git/config'
    ? encoder.encode(decoder.decode(bytes) + '\n[user]\nname = Release Editor\nemail = editor@example.invalid\n') : bytes]);
  const message = 'Revised title\n\nReviewed-by: Reviewer <reviewer@example.invalid>';
  const signed = message + '\nSigned-off-by: ' + committer + '\n';
  async function readNewCommit(result) {
    const oid = decoder.decode(result.results.at(-1)).slice(0, -1);
    return decoder.decode((await run(result.metadata, [['read-commit', oid]])).results[0]);
  }
  const amend = await run(withCommitter, [
    ['read-commit', initialSha], ['commit', '', '', message, '--amend', '--signoff'],
  ]);
  const oldCommit = decoder.decode(amend.results[0]);
  const newCommit = await readNewCommit(amend);
  assert.equal(newCommit.match(/^author .+$/m)[0], oldCommit.match(/^author .+$/m)[0]);
  assert.doesNotMatch(newCommit, /^parent /m);
  assert.ok(newCommit.includes('committer ' + committer));
  assert.ok(newCommit.endsWith('\n\n' + signed));
  const again = await run(amend.metadata, [['commit', '', '', signed, '--signoff', '--amend']]);
  assert.equal((await readNewCommit(again)).split('Signed-off-by:').length, 2);
  await assert.rejects(run(amend.metadata, [['commit', '', '', 'No changes']]), /Stage changes/);
  const empty = await run(amend.metadata, [['commit', '', '', 'Checkpoint', '--allow-empty']]);
  assert.ok((await readNewCommit(empty)).includes('parent ' + decoder.decode(amend.results[1]).slice(0, -1)));
  await assert.rejects(run([], [['init', 'main'], ['commit', ...identity, 'Root', '--amend']]), /no commit to amend/);

  const configured = await run(initial.metadata, [
    ['remotes'],
    ['remote-add', 'origin', 'https://github.com/example/project.git'],
    ['remote-add', 'publish', 'ssh://git@example.invalid/project'],
    ['remotes'],
  ]);
  assert.equal(decoder.decode(configured.results[0]), '');
  assert.deepEqual(decoder.decode(configured.results[3]).split('\0'), [
    'origin', 'https://github.com/example/project.git', 'publish', 'ssh://git@example.invalid/project', '',
  ]);
  const trackingConfig = configured.metadata.map(([name, bytes]) => [name, name !== '.git/config' ? bytes :
    encoder.encode(decoder.decode(bytes) + '\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n'
      + '[remote]\n\tpushDefault = publish\n'
      + '[branch "topic/feature"]\n\tpushRemote = origin\n')]);
  const trackedRemotes = await run(trackingConfig, [
    ['branch-remote', 'main', 'fetch'], ['branch-remote', 'main', 'push'],
    ['branch-remote', 'topic/feature', 'push'], ['branch-remote', 'absent', 'fetch'],
  ]);
  assert.deepEqual(trackedRemotes.results.map(bytes => bytes && decoder.decode(bytes)),
    ['origin\0', 'publish\0', 'origin\0', null]);
  assert.equal(trackedRemotes.metadata, null);
  await assert.rejects(run(configured.metadata, [['remote-add', 'origin', 'https://example.invalid/other']]), /already exists/);
  const removed = await run(configured.metadata, [['remote-remove', 'publish']]);
  const reopenedRemotes = await run(removed.metadata, [['remotes']]);
  assert.equal(decoder.decode(reopenedRemotes.results[0]), 'origin\0https://github.com/example/project.git\0');

  const reopened = await run([...initial.metadata, [path, encoder.encode('two\n')], ignored, scratch], [
    ['status'], ['read-head', path], ['resolve', 'HEAD'], ['diff-stat', 'index-worktree'],
    ['diff', 'head-worktree'], ['stage', path], ['diff-stat', 'head-index'],
    ['status'], ['unstage', path], ['status'], ['stage', path], ['commit', ...identity, 'Edit the file'],
    ['read-tree', initialSha, path], ['read-head', path], ['status'],
  ]);
  const [uncommitted, original, head, pendingStat, patch, , stagedStat, staged, , unstaged, , nextSha, past, current, clean] =
    reopened.results.map(bytes => decoder.decode(bytes));
  assert.deepEqual([uncommitted, original, head, staged, unstaged, past, current, clean], [
    `256\0${path}\0\0`, 'one\n', `${initialSha}\0`, `2\0${path}\0\0`, `256\0${path}\0\0`, 'one\n', 'two\n', '',
  ]);
  assert.match(nextSha, /^[a-f0-9]{40}\0$/);
  assert.notEqual(nextSha, `${initialSha}\0`);
  assert.equal(pendingStat, `1\x001\x00${path}\0`);
  assert.equal(stagedStat, pendingStat);
  assert.match(patch, /\n-one\n\+two\n/);

  const history = await run(reopened.metadata, [['branches'], ['show', 'HEAD']]);
  const [branches, details] = history.results.map(bytes => decoder.decode(bytes).split('\0'));
  assert.deepEqual(branches.slice(0, 4), ['refs/heads/main', '1', nextSha.slice(0, -1), 'Edit the file']);
  assert.equal(branches[5], identity[0]);
  assert.equal(branches[6], '1');
  assert.equal(details[0], nextSha.slice(0, -1));
  assert.equal(details[1].trimEnd(), 'Edit the file');
  assert.equal(details[3], identity[1]);
  assert.equal(details[4], identity[0]);
  assert.equal(history.metadata, null);

  const commitHistory = await run(reopened.metadata, [
    ['history', 'branch', 'main', 'date'], ['history', 'all', '', 'reverse'],
    ['read-commit', nextSha.slice(0, -1)], ['commit-files', 'HEAD', 'false'], ['history', 'all', '', 'author'],
  ]);
  const [currentGraph, reversedGraph, rawCommit, changes, authorGraph] = commitHistory.results.map(bytes => decoder.decode(bytes));
  const commitRecords = graph => {
    const fields = graph.split('\0');
    const records = [];
    for (let offset = 0; offset < fields.length - 1; offset += 3) {
      if (fields[offset] === 'C') records.push(fields.slice(offset + 1, offset + 3));
    }
    return records;
  };
  assert.deepEqual(commitRecords(currentGraph), [[nextSha.slice(0, -1), initialSha], [initialSha, '']]);
  assert.deepEqual(commitRecords(reversedGraph), commitRecords(currentGraph).reverse());
  assert.deepEqual(commitRecords(authorGraph), commitRecords(currentGraph));
  assert.ok(authorGraph.split('\0').some((field, index, fields) => field === 'A' && /^\d+$/.test(fields[index + 2])));
  assert.ok(currentGraph.includes('HEAD -> main'));
  assert.ok(rawCommit.includes(`parent ${initialSha}\n`));
  assert.match(rawCommit, /\n\nEdit the file/);
  assert.equal(changes, `files\0${path}\0` + '4\0one\n4\0two\n');

  const seed = decoder.decode((await run(reopened.metadata, [['read-commit', initialSha]])).results[0]);
  const tree = seed.split('\n')[0];
  const signatures = seed.split('\n').filter(line => /^(author|committer) /.test(line));
  function looseCommit(parents, message, treeLine = tree) {
    const payload = Buffer.from([treeLine, ...parents.map(sha => `parent ${sha}`), ...signatures, '', message, ''].join('\n'));
    const object = Buffer.concat([Buffer.from(`commit ${payload.length}\0`), payload]);
    const sha = createHash('sha1').update(object).digest('hex');
    return { sha, object: [`.git/objects/${sha.slice(0, 2)}/${sha.slice(2)}`, deflateSync(object)] };
  }
  const side = looseCommit([initialSha], 'Independent change\n\nÉdit [literal]');
  const merge = looseCommit([nextSha.slice(0, -1), side.sha], 'Merge two branches');
  const tip = nextSha.slice(0, -1);
  const pushed = [
    ...reopened.metadata, side.object, merge.object,
    ['.git/refs/remotes/origin/feature', encoder.encode(tip + '\n')],
    ['.git/refs/remotes/origin/main', encoder.encode(merge.sha + '\n')],
    ['.git/refs/remotes/origin/HEAD', encoder.encode('ref: refs/remotes/origin/main\n')],
    ['.git/refs/remotes/other/side', encoder.encode(side.sha + '\n')],
  ];
  const remoteBranches = await run(pushed, [['remotes-containing-head']]);
  assert.deepEqual(decoder.decode(remoteBranches.results[0]).split('\0').filter(Boolean).sort(),
    ['origin/feature', 'origin/main']);
  const stagedFile = encoder.encode('kept staged\n');
  const stagedBeforeReset = await run(pushed, [['set-index-text', path, 'false']], stagedFile);
  const files = [[path, encoder.encode('kept unstaged\n')], ignored];
  const soft = await run([...stagedBeforeReset.metadata, ...files], [['reset', 'soft', 'HEAD^'], ['resolve', 'HEAD'],
    ['read-index', path], ['diff', 'index-worktree'], ['resolve', 'ORIG_HEAD']]);
  assert.equal(soft.worktree, null);
  assert.equal(decoder.decode(soft.results[1]), initialSha + '\0');
  assert.deepEqual(soft.results[2], stagedFile);
  assert.match(decoder.decode(soft.results[3]), /\+kept unstaged/);
  assert.equal(decoder.decode(soft.results[4]), tip + '\0');
  const mixed = await run([...stagedBeforeReset.metadata, ...files], [['reset', 'mixed', 'HEAD^'], ['read-index', path]]);
  assert.equal(mixed.worktree, null);
  assert.equal(decoder.decode(mixed.results[1]), 'one\n');
  await assert.rejects(run(soft.metadata, [['reset', 'soft', 'HEAD^']]), /Resetting the commit/);
  const amendedMerge = await run([...reopened.metadata, side.object, merge.object,
    ['.git/refs/heads/main', encoder.encode(merge.sha + '\n')],
  ], [['commit', ...identity, 'Revised merge message', '--amend']]);
  const mergeParents = (await readNewCommit(amendedMerge)).match(/^parent [0-9a-f]+$/gm);
  assert.deepEqual(mergeParents, ['parent ' + nextSha.slice(0, -1), 'parent ' + side.sha]);
  const merged = await run([
    ...reopened.metadata, side.object, merge.object,
    ['.git/refs/heads/main', encoder.encode(`${merge.sha}\n`)],
  ], [
    ['history', 'branch', 'main', 'date'], ['commit-files', 'HEAD', 'false'],
    ['search-commits', 'branch', 'main', 'ignore-case', 'édit [literal]'],
    ['search-commits', 'all', '', 'literal', '[literal]'],
    ['search-commits', 'all', '', 'literal', 'édit'],
    ['search-commits', 'all', '', 'hash', side.sha.slice(0, 8).toUpperCase()],
    ['search-commits', 'revision', nextSha.slice(0, -1), 'literal', '[literal]'],
  ]);
  const mergeRecords = commitRecords(decoder.decode(merged.results[0]));
  assert.deepEqual(mergeRecords[0], [merge.sha, `${nextSha.slice(0, -1)} ${side.sha}`]);
  assert.ok(mergeRecords.some(([sha]) => sha === side.sha));
  assert.equal(decoder.decode(merged.results[1]), `files\0${path}\0` + '4\0two\n4\0one\n');
  assert.deepEqual(merged.results.slice(2).map(bytes => decoder.decode(bytes)), [
    side.sha + '\0', side.sha + '\0', '', side.sha + '\0', '',
  ]);
  assert.equal(merged.metadata, null);

  // An existing repository can have packed refs and a detached HEAD.
  const committedSha = nextSha.slice(0, -1);
  const packed = reopened.metadata.filter(([name]) => !['.git/HEAD', '.git/refs/heads/main'].includes(name));
  packed.push(
    ['.git/HEAD', encoder.encode(`${committedSha}\n`)],
    ['.git/packed-refs', encoder.encode(`${committedSha} refs/heads/main\n${initialSha} refs/remotes/origin/main\n${initialSha} refs/tags/v1\n`)],
  );
  const detached = await run(packed, [['branches'], ['resolve', 'refs/heads/main'], ['show', 'refs/remotes/origin/main'], ['history', 'all', '', 'topo']]);
  const [detachedBranches, packedMain, remoteCommit, graphRefs] = detached.results.map(bytes => decoder.decode(bytes).split('\0'));
  const names = new Map();
  for (let offset = 0; offset < detachedBranches.length - 1; offset += 7) {
    names.set(detachedBranches[offset], detachedBranches.slice(offset + 1, offset + 3));
  }
  assert.deepEqual(names.get('HEAD'), ['1', committedSha]);
  assert.deepEqual(names.get('refs/heads/main'), ['0', committedSha]);
  assert.deepEqual(names.get('refs/remotes/origin/main'), ['0', initialSha]);
  assert.equal(packedMain[0], committedSha);
  assert.equal(remoteCommit[0], initialSha);
  assert.ok(graphRefs.includes('refs/tags/v1'));
  assert.ok(graphRefs.includes('HEAD'));

  const parentObject = `.git/objects/${initialSha.slice(0, 2)}/${initialSha.slice(2)}`;
  const shallow = await run([
    ...reopened.metadata.filter(([name]) => name !== parentObject),
    ['.git/shallow', encoder.encode(`${committedSha}\n`)],
  ], [
    ['commit-files', 'HEAD', 'false'], ['commit-files', 'HEAD', 'true'], ['history', 'all', '', 'date'],
  ]);
  assert.equal(decoder.decode(shallow.results[0]), 'shallow\0');
  assert.ok(decoder.decode(shallow.results[1]).includes(`${path}\0-\0` + '4\0two\n'));
  assert.deepEqual(commitRecords(decoder.decode(shallow.results[2])), [[committedSha, '']]);

  const deleted = await run([...reopened.metadata, ignored, scratch], [
    ['status'], ['stage-deletion', path], ['status'], ['read-index', path],
  ]);
  assert.equal(decoder.decode(deleted.results[0]), `512\0${path}\0\0`);
  assert.equal(decoder.decode(deleted.results[2]), `4\0${path}\0\0`);
  assert.equal(deleted.results[3], null);
  await assert.rejects(run(deleted.metadata, [['stage', '../outside']]), /Invalid Git arguments/);
  await assert.rejects(run(deleted.metadata, [['stage', '.git/HEAD']]), /Invalid Git arguments/);
  await assert.rejects(run([['../outside', encoder.encode('outside')]], [['head']]), /Invalid Git snapshot entry/);
  const hunkPath = 'normalized.txt';
  const originalText = 'first\nmiddle\nlast\n';
  const edited = 'first edited\nmiddle\nlast edited\n';
  const selected = 'first edited\nmiddle\nlast\n';
  const attributes = ['.gitattributes', encoder.encode('normalized.txt text eol=lf\n')];
  const baseline = await run([[hunkPath, encoder.encode(originalText)], attributes], [
    ['init', 'main'], ['stage', hunkPath], ['commit', ...identity, 'Initial file'],
  ]);
  const editedFiles = [[hunkPath, encoder.encode(edited)], attributes];
  const stagedHunk = await run([...baseline.metadata, ...editedFiles], [
    ['set-index-text', hunkPath, 'false'],
  ], encoder.encode(selected.replaceAll('\n', '\r\n')));
  assert.equal(stagedHunk.worktree, null);
  const hunkState = await run([...stagedHunk.metadata, ...editedFiles], [
    ['read-index', hunkPath], ['read-head', hunkPath], ['diff', 'head-index'], ['diff', 'index-worktree'],
  ]);
  const [index, committed, stagedPatch, unstagedPatch] = hunkState.results.map(bytes => decoder.decode(bytes));
  assert.equal(index, selected);
  assert.equal(committed, originalText);
  assert.match(stagedPatch, /\n-first\n\+first edited\n/);
  assert.doesNotMatch(stagedPatch, /\+last edited/);
  assert.match(unstagedPatch, /\n-last\n\+last edited\n/);
  assert.doesNotMatch(unstagedPatch, /\+first edited/);

  const unstagedHunk = await run([...stagedHunk.metadata, ...editedFiles], [
    ['set-index-text', hunkPath, 'false'],
  ], encoder.encode(originalText));
  const partial = await run([...unstagedHunk.metadata, ...editedFiles], [
    ['read-index', hunkPath], ['diff', 'head-index'], ['diff', 'index-worktree'],
  ]);
  assert.equal(decoder.decode(partial.results[0]), originalText);
  assert.equal(decoder.decode(partial.results[1]), '');
  assert.match(decoder.decode(partial.results[2]), /\+first edited[\s\S]*\+last edited/);

  const emptyBlob = await run(stagedHunk.metadata, [
    ['set-index-text', hunkPath, 'true'],
  ], new Uint8Array());
  const executable = await run(emptyBlob.metadata, [['read-index', hunkPath], ['diff', 'head-index']]);
  assert.equal(executable.results[0].length, 0);
  assert.match(decoder.decode(executable.results[1]), /new mode 100755/);
  await assert.rejects(run(stagedHunk.metadata, [['set-index-text', hunkPath, 'false']]), /Invalid Git file content/);
  await assert.rejects(run(stagedHunk.metadata, [['set-index-text', '.git/HEAD', 'false']], encoder.encode(originalText)), /Invalid Git arguments/);

  const branch = await run([...baseline.metadata, ...editedFiles], [['create-branch', 'feature', '']]);
  const headReference = metadata => decoder.decode(metadata.find(([name]) => name === '.git/HEAD')[1]).trim();
  assert.equal(headReference(branch.metadata), 'ref: refs/heads/feature');
  assert.deepEqual(branch.worktree, { changed: [], removed: [] });
  const branchCommit = await run([...branch.metadata, ...editedFiles], [
    ['stage', hunkPath], ['commit', ...identity, 'Feature changes'],
  ]);
  const contaminated = [[hunkPath, encoder.encode('local edit\n')], attributes];
  const protectedStage = await run([...branchCommit.metadata, ...contaminated], [['stage', hunkPath]]);
  await assert.rejects(run([...protectedStage.metadata, ...contaminated], [['switch-branch', 'main']]), /conflict/);
  const switched = await run([...branchCommit.metadata, ...editedFiles], [['switch-branch', 'main']]);
  assert.equal(headReference(switched.metadata), 'ref: refs/heads/main');
  assert.deepEqual(switched.worktree.changed.map(([name, bytes]) => [name, decoder.decode(bytes)]), [[hunkPath, originalText]]);
  assert.deepEqual(switched.worktree.removed, []);
  await assert.rejects(
    run(switched.metadata, [['delete-branch', 'feature', 'false', 'false']]), /not fully merged/,
  );
  const renamed = await run(switched.metadata, [['rename-branch', 'feature', 'updated-feature']]);
  const dropped = await run(renamed.metadata, [['delete-branch', 'updated-feature', 'false', 'true']]);
  const remaining = await run(dropped.metadata, [['branches']]);
  assert.doesNotMatch(decoder.decode(remaining.results[0]), /refs\/heads\/updated-feature/);

  const textFile = (file, text) => [file, encoder.encode(text)];
  const stashBase = Array.from({ length: 15 }, (_, index) => `line ${index + 1}\n`).join('');
  const stagedText = stashBase.replace('line 1\n', 'staged first\n');
  const unstagedText = stashBase.replace('line 15\n', 'unstaged last\n');
  const bothEdits = stagedText.replace('line 15\n', 'unstaged last\n');
  const stashRoot = await run([textFile('selected.txt', 'base\n'), textFile('partial.txt', stashBase)], [
    ['init', 'main'], ['stage', 'selected.txt'], ['stage', 'partial.txt'], ['commit', ...identity, 'Stash baseline'],
  ]);
  const stashConfig = textFile('.git/config', `[core]\nrepositoryformatversion = 0\n[user]\nname = ${identity[0]}\nemail = ${identity[1]}\n`);
  const stashMetadata = stashRoot.metadata.filter(([file]) => file !== '.git/config').concat([stashConfig]);
  const partialStage = await run(stashMetadata, [['set-index-text', 'partial.txt', 'false']], encoder.encode(stagedText));
  const dirtyFiles = [
    textFile('selected.txt', 'changed\n'), textFile('partial.txt', bothEdits),
    textFile('new.txt', 'selected new file\n'), textFile('left.txt', 'unselected new file\n'),
  ];
  const saved = await run([...partialStage.metadata, ...dirtyFiles], [
    ['stash-save', 'Selected files', 'selected.txt', 'new.txt'],
    ['stash-list'], ['read-index', 'partial.txt'],
  ]);
  assert.match(decoder.decode(saved.results[1]), /^stash@\{0\}\0[0-9a-f]{40}\0\d+\0On main: Selected files\n$/);
  assert.equal(decoder.decode(saved.results[2]), stagedText);
  assert.deepEqual(saved.worktree.removed, ['new.txt']);
  assert.deepEqual(saved.worktree.changed.map(([file, bytes]) => [file, decoder.decode(bytes)]), [
    ['selected.txt', 'base\n'],
  ]);
  const afterSave = [textFile('selected.txt', 'base\n'), ...dirtyFiles.filter(([file]) => ['partial.txt', 'left.txt'].includes(file))];
  const stagedStash = await run([...saved.metadata, ...afterSave], [
    ['stash-staged', 'Just staged'], ['stash-list'], ['read-index', 'partial.txt'],
  ]);
  assert.match(decoder.decode(stagedStash.results[1]), /On main: Just staged\n[\s\S]*On main: Selected files\n/);
  assert.equal(decoder.decode(stagedStash.results[2]), stashBase);
  assert.deepEqual(stagedStash.worktree.changed.map(([file, bytes]) => [file, decoder.decode(bytes)]), [
    ['partial.txt', unstagedText],
  ]);
  assert.deepEqual(stagedStash.worktree.removed, []);
  const savedFiles = afterSave.map(([file, bytes]) => file === 'partial.txt' ? textFile(file, unstagedText) : [file, bytes]);
  const cleanForApply = savedFiles.map(([file, bytes]) => file === 'partial.txt' ? textFile(file, stashBase) : [file, bytes]);
  const appliedStash = await run([...stagedStash.metadata, ...cleanForApply], [['stash-apply', '0'], ['stash-list']]);
  assert.match(decoder.decode(appliedStash.results[1]), /On main: Just staged/);
  assert.deepEqual(appliedStash.worktree.changed.map(([file, bytes]) => [file, decoder.decode(bytes)]), [
    ['partial.txt', stagedText],
  ]);
  await assert.rejects(run([
    ...stagedStash.metadata, ...savedFiles, textFile('new.txt', 'conflicting file\n'),
  ], [['stash-pop', '1']]), /conflict|exist|overwrite/i);
  const poppedStash = await run([...stagedStash.metadata, ...savedFiles], [['stash-pop', '1'], ['stash-list']]);
  assert.doesNotMatch(decoder.decode(poppedStash.results[1]), /Selected files/);
  assert.deepEqual(poppedStash.worktree.changed.map(([file, bytes]) => [file, decoder.decode(bytes)]).sort(), [
    ['new.txt', 'selected new file\n'], ['selected.txt', 'changed\n'],
  ]);
  const emptyStash = await run(poppedStash.metadata, [['stash-drop', '0'], ['stash-list']]);
  assert.equal(decoder.decode(emptyStash.results[1]), '');
  await assert.rejects(run(poppedStash.metadata, [['stash-drop', '-1']]), /Invalid Git stash index/);
  await assert.rejects(run(poppedStash.metadata, [['stash-save', '', '.git/HEAD']]), /Invalid Git arguments/);

  const renamedFiles = [textFile('renamed.txt', 'base\n'), textFile('partial.txt', stashBase)];
  const stagedRename = await run([...stashMetadata, ...renamedFiles], [
    ['stage-deletion', 'selected.txt'], ['stage', 'renamed.txt'], ['status'],
  ]);
  assert.match(decoder.decode(stagedRename.results[2]), /8\0renamed.txt\0selected.txt/);
  const renamedStash = await run([...stagedRename.metadata, ...renamedFiles], [
    ['stash-save', 'Rename', 'renamed.txt'], ['status'],
  ]);
  assert.equal(decoder.decode(renamedStash.results[1]), '');
  assert.deepEqual(renamedStash.worktree.removed, ['renamed.txt']);
  assert.deepEqual(renamedStash.worktree.changed.map(([file, bytes]) => [file, decoder.decode(bytes)]), [
    ['selected.txt', 'base\n'],
  ]);

  const binaryBefore = Uint8Array.of(0, 9, 0, 9);
  const binaryAfter = Uint8Array.of(0, 8, 1, 8);
  const binaryRoot = await run([...stashMetadata, ['binary.dat', binaryBefore]], [
    ['stage', 'binary.dat'], ['commit', ...identity, 'Binary baseline'],
  ]);
  const binaryStaged = await run([...binaryRoot.metadata, ['binary.dat', binaryAfter]], [
    ['stage', 'binary.dat'], ['stash-staged', 'Binary change'],
  ]);
  assert.deepEqual(binaryStaged.worktree.changed, [['binary.dat', binaryBefore]]);

  const blameCommit = decoder.decode(branchCommit.results[1]).slice(0, -1);
  const rootCommit = decoder.decode(baseline.results[2]).slice(0, -1);
  const blameRepo = [
    ...branchCommit.metadata, ...editedFiles,
    ['.git/refs/tags/feature-tip', encoder.encode(blameCommit+'\n')],
    ['.mailmap', encoder.encode('Mapped Author <mapped@example.invalid> <author@example.invalid>\n')],
  ];
  function blameRecords(bytes) {
    const fields = decoder.decode(bytes).split('\0');
    const results = { H: [], M: [], P: [], T: [] };
    const lengths = { H: 15, M: 2, P: 4, T: 2 };
    for (let i = 0; i < fields.length - 1; ) {
      const kind = fields[i++];
      assert.ok(lengths[kind], kind);
      results[kind].push(fields.slice(i, i + lengths[kind]));
      i += lengths[kind];
    }
    return results;
  }
  const historical = await run(blameRepo, [['blame-revision', hunkPath, blameCommit]]);
  assert.equal(historical.metadata, null);
  const blamed = blameRecords(historical.results[0]);
  assert.deepEqual(blamed.H.map(row=>row.slice(0,6)), [
    [blameCommit,'1','1','1',hunkPath,'0'],
    [rootCommit,'2','1','2',hunkPath,'1'],
    [blameCommit,'3','1','3',hunkPath,'0'],
  ]);
  assert.ok(blamed.H.every(row=>row[7]==='Mapped Author' && row[8]==='<mapped@example.invalid>'));
  assert.ok(blamed.M.some(([sha,message])=>sha===blameCommit && message==='Feature changes'));
  assert.deepEqual(blamed.P, [[blameCommit,hunkPath,rootCommit,hunkPath]]);
  assert.deepEqual(blamed.T, [[blameCommit,'feature-tip']]);
  const dirtyBlame = encoder.encode('first edited\r\nunsaved middle\r\nlast edited\r\n');
  const dirtyLines = await run(blameRepo, [['blame-buffer',hunkPath,String(dirtyBlame.byteLength)]],dirtyBlame);
  assert.equal(dirtyLines.metadata,null);
  const dirty = blameRecords(dirtyLines.results[0]);
  assert.deepEqual(dirty.H.map(row=>row.slice(0,2)), [
    [blameCommit,'1'],['0'.repeat(40),'2'],[blameCommit,'3'],
  ]);
  const untrackedBlame = await run(blameRepo,[['blame-revision','untracked.txt',blameCommit]]);
  assert.equal(untrackedBlame.results[0],null);
  await assert.rejects(run(blameRepo,[['blame-buffer',hunkPath,'2']],dirtyBlame), /Invalid Git file content/);

  const oldPath = 'old é file.txt';
  const newPath = 'moved file.txt';
  const renameOriginal = [
    'original content shared by both revisions',
    'a distinct line of prose to make the rename clear',
    'this line changes while the rest remains intact',
    'another stable line of code for the example',
    'old and new filenames share this further line',
    'trailing lines are kept as further evidence',
    '',
  ].join('\n');
  const renameBase = await run([[oldPath,encoder.encode(renameOriginal)]], [
    ['init','main'],['stage',oldPath],['commit',...identity,'Before moving the file'],
  ]);
  const moved = renameOriginal.replace('this line changes while the rest remains intact','edited after changing the filename');
  const renameHead = await run([...renameBase.metadata,[newPath,encoder.encode(moved)]], [
    ['stage-deletion',oldPath],['stage',newPath],['commit',...identity,'Move the file and edit a line'],
  ]);
  const beforeRename = decoder.decode(renameBase.results[2]).slice(0,-1);
  const afterRename = decoder.decode(renameHead.results[2]).slice(0,-1);
  const renames = blameRecords((await run(renameHead.metadata,[['blame-revision',newPath,afterRename]])).results[0]);
  assert.deepEqual(renames.H.map(row=>row.slice(0,6)), [
    [beforeRename,'1','2','1',oldPath,'1'],
    [afterRename,'3','1','3',newPath,'0'],
    [beforeRename,'4','3','4',oldPath,'1'],
  ]);
  assert.deepEqual(renames.P, [[afterRename,newPath,beforeRename,oldPath]]);

  const unrelated = await run([...renameHead.metadata, ['elsewhere.txt', encoder.encode('unrelated')]], [
    ['stage', 'elsewhere.txt'], ['commit', ...identity, 'Before moving the other file'],
  ]);
  const followed = await run(unrelated.metadata, [
    ['history', 'path', newPath, 'date'], ['history', 'path', newPath, 'reverse'],
    ['search-commits', 'path', newPath, 'ignore-case', 'before MOVING'],
    ['search-commits', 'path', newPath, 'hash', beforeRename.slice(0, 8)],
    ['history', 'path', 'missing.txt', 'date'],
  ]);
  const commitIds = bytes => decoder.decode(bytes).split('\0')
    .filter((value, index, fields) => index % 3 === 1 && fields[index - 1] === 'C');
  assert.deepEqual(commitIds(followed.results[0]), [afterRename, beforeRename]);
  assert.deepEqual(commitIds(followed.results[1]), [beforeRename, afterRename]);
  assert.equal(decoder.decode(followed.results[2]), beforeRename + '\0');
  assert.equal(decoder.decode(followed.results[3]), beforeRename + '\0');
  assert.deepEqual(commitIds(followed.results[4]), []);
  assert.equal(followed.metadata, null);
  await assert.rejects(run(unrelated.metadata, [['history', 'path', '../private.txt', 'date']]), /Invalid Git arguments/);

  const sidePath = 'side notes.txt';
  const sideText = 'An independent document.\nA second line exists on this branch alone.\n';
  const sideBase = await run([...renameBase.metadata, [sidePath, encoder.encode(sideText)]], [
    ['stage', sidePath], ['commit', ...identity, 'Add the side notes'],
  ]);
  const sideBaseSha = decoder.decode(sideBase.results[1]).slice(0, -1);
  const sideRename = await run([...sideBase.metadata, [newPath, encoder.encode(sideText)]], [
    ['stage-deletion', sidePath], ['stage', newPath], ['commit', ...identity, 'Alternate branch rename'],
  ]);
  const sideRenameSha = decoder.decode(sideRename.results[2]).slice(0, -1);
  const [renameTree] = decoder.decode((await run(renameHead.metadata, [['read-commit', afterRename]])).results[0]).split('\n');
  const renameMerge = looseCommit([afterRename, sideRenameSha], 'Merge the two renames', renameTree);
  const renameMergeRepo = [...new Map([
    ...renameHead.metadata, ...sideBase.metadata, ...sideRename.metadata, renameMerge.object,
    ['.git/refs/heads/main', encoder.encode(`${renameMerge.sha}\n`)],
  ])];
  const mergedFileHistory = await run(renameMergeRepo, [
    ['history', 'path', newPath, 'date'], ['history', 'path', newPath, 'reverse'],
    ['search-commits', 'path', newPath, 'literal', 'Alternate branch rename'],
  ]);
  const historyIds = commitIds(mergedFileHistory.results[0]);
  assert.equal(historyIds.length, 4);
  assert.deepEqual(new Set(historyIds.slice(0, 3)), new Set([afterRename, sideBaseSha, sideRenameSha]));
  assert.ok(historyIds.indexOf(sideRenameSha) < historyIds.indexOf(sideBaseSha));
  assert.equal(historyIds.at(-1), beforeRename);
  assert.deepEqual(commitIds(mergedFileHistory.results[1]), historyIds.toReversed());
  assert.equal(decoder.decode(mergedFileHistory.results[2]), sideRenameSha + '\0');

  const exactCopy = 'exact copy.txt';
  const editedCopy = 'edited copy.txt';
  const copyHead = await run([
    ...renameBase.metadata, [oldPath, encoder.encode(renameOriginal)],
    [exactCopy, encoder.encode(renameOriginal)], [editedCopy, encoder.encode(moved)],
  ], [
    ['stage', exactCopy], ['stage', editedCopy], ['commit', ...identity, 'Copy the original notes twice'],
  ]);
  const copied = decoder.decode(copyHead.results[2]).slice(0, -1);
  const [copyTree] = decoder.decode((await run(copyHead.metadata, [['read-commit', copied]])).results[0]).split('\n');
  const copyMerge = looseCommit([afterRename, copied], 'Merge copies from the side branch', copyTree);
  const mergedCopies = [...new Map([
    ...renameHead.metadata, ...copyHead.metadata, copyMerge.object,
    ['.git/refs/heads/main', encoder.encode(copyMerge.sha + '\n')],
  ])];
  for (const target of [exactCopy, editedCopy]) {
    const history = await run(copyHead.metadata, [
      ['history', 'path', target, 'date'], ['history', 'path', target, 'reverse'],
      ['search-commits', 'path', target, 'literal', 'Before moving the file'],
    ]);
    assert.deepEqual(commitIds(history.results[0]), [copied, beforeRename]);
    assert.deepEqual(commitIds(history.results[1]), [beforeRename, copied]);
    assert.equal(decoder.decode(history.results[2]), beforeRename + '\0');
    const merged = await run(mergedCopies, [['history', 'path', target, 'topo']]);
    const ids = commitIds(merged.results[0]);
    assert.ok(ids.includes(copied));
    assert.equal(ids.at(-1), beforeRename);
    assert.equal(ids.filter(id => id === beforeRename).length, 1);
  }

  const otherFiles = ['a', 'b', 'c', 'd'].map(name => [name, encoder.encode(`other file ${name}\n`)]);
  const manySources = await run([...renameBase.metadata, ...otherFiles], [
    ...otherFiles.map(([name]) => ['stage', name]), ['commit', ...identity, 'Add unrelated files'],
  ]);
  const limitedConfig = manySources.metadata.map(([path, bytes]) => [path, path === '.git/config'
    ? encoder.encode(decoder.decode(bytes) + '\n[diff]\n\trenameLimit = 1\n') : bytes]);
  const exactHead = await run([...limitedConfig, [exactCopy, encoder.encode(renameOriginal)]], [
    ['stage', exactCopy], ['commit', ...identity, 'Copy notes with a limited similarity search'],
  ]);
  const beyondLimit = await run(exactHead.metadata, [['history', 'path', exactCopy, 'date']]);
  assert.deepEqual(commitIds(beyondLimit.results[0]), [decoder.decode(exactHead.results[1]).slice(0, -1), beforeRename]);

  const shallowObject = `.git/objects/${beforeRename.slice(0,2)}/${beforeRename.slice(2)}`;
  const shallowRename = [
    ...renameHead.metadata.filter(([name])=>name!==shallowObject),
    ['.git/shallow',encoder.encode(afterRename+'\n')],
  ];
  const shallowBlame = await run(shallowRename, [['blame-revision',newPath,afterRename]]);
  const shallowLines = blameRecords(shallowBlame.results[0]);
  assert.deepEqual(shallowLines.H.map(row=>row.slice(0,6)), [[afterRename,'1','6','1',newPath,'1']]);
  assert.deepEqual(shallowLines.P,[]);
  const shallowHistory = await run(shallowRename, [['history', 'path', newPath, 'date']]);
  assert.deepEqual(commitIds(shallowHistory.results[0]), [afterRename]);

  const reads = [];
  const folders = new LocalFolders();
  globalThis.zedLocalFolders = folders;
  t.after(() => { delete globalThis.zedLocalFolders; });
  const snapshotPath = await folders.mount(folderFixture([
    ...renameHead.metadata, [newPath, encoder.encode(moved + 'Line edited outside the editor.\n')],
    ['.git/hooks/unused', encoder.encode('fixture')],
    ['generated/.gitignore', encoder.encode('ignored.bin\n')],
    ['generated/ignored.bin', new Uint8Array(17 * 1024 * 1024)],
    ['untracked.txt', encoder.encode('not staged')],
  ], reads));
  const mountedWorker = new EventTarget();
  mountedWorker.terminate = () => {};
  mountedWorker.postMessage = (message, transfers) => {
    const { id, entries, operations, input } = structuredClone(message, { transfer: transfers });
    run(entries, operations, input).then(
      data => mountedWorker.dispatchEvent(new MessageEvent('message', { data: { ...data, id } })),
      error => mountedWorker.dispatchEvent(new MessageEvent('message', { data: { error: error.message, id } })),
    );
  };
  const mountedGit = new BrowserGit(() => mountedWorker);
  t.after(() => mountedGit.stop(new Error('Test finished')));
  await assert.rejects(mountedGit.requestSelectedFolder(snapshotPath, false, [['commit', ...identity, 'Write']]), /Git changes/);
  await assert.rejects(mountedGit.requestSelectedFolder(snapshotPath, false, [['remote-add', 'origin', 'https://example.invalid']]), /Git changes/);
  assert.deepEqual(reads, []);
  const remoteReads = [];
  const remoteMount = await folders.mount(folderFixture([
    ...trackingConfig, ...originRefs,
    ['.git/objects/pack/large.fixture', new Uint8Array(17 * 1024 * 1024)],
  ], remoteReads));
  const diskRemotes = await mountedGit.requestSelectedFolder(remoteMount, false, [
    ['remotes'], ['branch-remote', 'main', 'fetch'], ['default-branch', 'true'],
  ]);
  assert.equal(decoder.decode(diskRemotes.results[2]), 'origin/trunk\0');
  assert.equal(decoder.decode(diskRemotes.results[1]), 'origin\0');
  assert.match(decoder.decode(diskRemotes.results[0]), /https:\/\/github\.com\/example\/project\.git/);
  assert.ok(!remoteReads.some(path => path.startsWith('.git/objects/')));
  await assert.rejects(mountedGit.requestSelectedFolder('/home/web', false, [['head']]), /Choose a local folder/);
  const diskHistory = await mountedGit.requestSelectedFolder(snapshotPath, false, [
    ['history', 'path', newPath, 'date'], ['branches'], ['remotes'],
  ]);
  assert.deepEqual(commitIds(diskHistory.results[0]), [afterRename, beforeRename]);
  assert.equal(decoder.decode(diskHistory.results[1]).split('\0')[0], 'refs/heads/main');
  assert.equal(decoder.decode(diskHistory.results[2]), '');
  assert.ok(reads.includes('.git/config'));
  assert.ok(!reads.includes(newPath) && !reads.includes('.git/hooks/unused'));
  await t.test('mounted history reads loose objects on demand in the WASI worker', async t => {
    const unused = '.git/objects/00/' + '0'.repeat(38);
    const mount = await folders.mount(folderFixture([
      ...initial.metadata, [unused, new Uint8Array(17 * 1024 * 1024)],
    ], []));
    const snapshot = await folders.gitSnapshot(mount, false);
    const diskObjects = snapshot.filter(([, value]) => value instanceof Blob);
    assert.ok(diskObjects.length > 1);
    assert.equal(new Map(diskObjects).get(unused).size, 17 * 1024 * 1024);

    // Node has no FileReaderSync. Supply the same synchronous range interface
    // over fixture bytes and record which objects libgit2 actually requests.
    const contents = new Map(initial.metadata);
    const accesses = new Set();
    class FixtureReader {
      readAsArrayBuffer(range) { return range; }
    }
    globalThis.FileReaderSync = FixtureReader;
    t.after(() => { delete globalThis.FileReaderSync; });
    for (const [name, file] of diskObjects) {
      t.mock.method(file, 'slice', (start, end) => {
        accesses.add(name);
        assert.notEqual(name, unused);
        return contents.get(name).slice(start, end).buffer;
      });
    }
    const head = await run(snapshot, [['read-head', path]]);
    assert.equal(decoder.decode(head.results[0]), 'one\n');
    assert.ok(accesses.size > 0);
    await assert.rejects(run(snapshot, [['stage', path]]), /read-only/);
  });

  const diskStatus = await mountedGit.requestSelectedFolder(snapshotPath, true, [['status'], ['diff', 'index-worktree']]);
  assert.equal(diskStatus.metadata, null);
  assert.equal(diskStatus.worktree, null);
  assert.match(decoder.decode(diskStatus.results[0]), /moved file\.txt/);
  assert.match(decoder.decode(diskStatus.results[0]), /untracked\.txt/);
  assert.doesNotMatch(decoder.decode(diskStatus.results[0]), /ignored\.bin/);
  assert.match(decoder.decode(diskStatus.results[1]), /\+Line edited outside the editor\./);
  assert.ok(reads.includes('generated/.gitignore'));
  assert.ok(!reads.includes('generated/ignored.bin') && !reads.includes('untracked.txt'));

  await t.test('disk status prunes ignored directories and preserves tracked files and negations', async t => {
    const bytes = text => encoder.encode(text);
    const entries = [
      ...initial.metadata, [path, bytes('tracked change\n')],
      ['.gitignore', bytes('/source/\n/cache-*/\n!/cache-keep/\n')],
      ['.git/info/exclude', bytes('local-only/\n')],
      ['cache-keep/new.txt', bytes('included')],
      ['pkg/.gitignore', bytes('build/\n')],
      ['pkg/show.txt', bytes('included')],
      ['source/untracked.txt', bytes('ignored')],
      ['local-only/junk', bytes('ignored')],
      ['cache-one/junk', bytes('ignored')],
    ];
    for (let index = 0; index < 8200; index++) entries.push(['pkg/build/' + index, bytes('x')]);
    const inspected = [];
    const directory = folderFixture(entries, inspected);
    const excluded = directory.children.get('local-only');
    const scan = t.mock.method(excluded, 'values');
    const root = await folders.mount(directory);
    const { results } = await mountedGit.requestSelectedFolder(root, true, [['status'], ['diff', 'index-worktree']]);
    const status = decoder.decode(results[0]);
    assert.ok(status.includes(path) && status.includes('pkg/show.txt') && status.includes('cache-keep/new.txt'));
    assert.doesNotMatch(status, /pkg\/build|cache-one|local-only|source\/untracked/);
    assert.match(decoder.decode(results[1]), /\+tracked change/);
    assert.ok(inspected.includes('pkg/.gitignore'));
    assert.equal(scan.mock.callCount(), 0);

    directory.children.get('.git').children.get('info').children.delete('exclude');
    const refreshed = await mountedGit.requestSelectedFolder(root, true, [['status']]);
    assert.ok(decoder.decode(refreshed.results[0]).includes('local-only/junk'));
    assert.equal(scan.mock.callCount(), 1);
  });

  await t.test('disk diffs read large tracked files through the worker', async t => {
    const binary = ['asset.bin', new Uint8Array(17 * 1024 * 1024)];
    const committed = await run([...initial.metadata, binary], [
      ['stage', binary[0]], ['commit', ...identity, 'Add binary asset'],
    ]);
    const edited = [path, encoder.encode('edited text\n')];
    const files = new Map([...committed.metadata, binary, edited, ignored]);
    const root = await folders.mount(folderFixture(files, []));
    const snapshot = await folders.gitSnapshot(root, true);
    const asset = new Map(snapshot).get(binary[0]);
    assert.ok(asset instanceof Blob);
    assert.equal(asset.size, binary[1].length);
    const queries = [['status'], ['diff', 'index-worktree']];
    await assert.rejects(run(snapshot, queries), /cannot read large Git repositories incrementally/);

    let assetReads = 0;
    globalThis.FileReaderSync = class {
      readAsArrayBuffer(range) { return range; }
    };
    t.after(() => { delete globalThis.FileReaderSync; });
    for (const [name, file] of snapshot) {
      if (!(file instanceof Blob)) continue;
      t.mock.method(file, 'slice', (start, end) => {
        if (name === binary[0]) assetReads++;
        return files.get(name).slice(start, end).buffer;
      });
    }
    const { results } = await run(snapshot, queries);
    assert.ok(assetReads > 0);
    assert.ok(decoder.decode(results[0]).includes(path));
    assert.ok(!decoder.decode(results[0]).includes(binary[0]));
    assert.match(decoder.decode(results[1]), /\+edited text/);
    await assert.rejects(run(snapshot, [['stage', path]]), /read-only/);
  });

  await t.test('branch comparisons use the common ancestor and include tracked worktree edits', async () => {
    const file = (name, contents) => [name, encoder.encode(contents)];
    const baseOnly = file('main-only.txt', 'only on main\n');
    const advanced = await run([...initial.metadata, tracked, ignored, baseOnly], [
      ['stage', baseOnly[0]], ['commit', ...identity, 'Advance main'],
    ]);
    const topicName = 'topic file.txt';
    const topicFile = file(topicName, 'committed on topic\n');
    const topic = await run([...initial.metadata, tracked, ignored, topicFile], [
      ['stage', topicName], ['commit', ...identity, 'Advance topic'],
    ]);
    const branchHistory = new Map(advanced.metadata);
    for (const [name, bytes] of topic.metadata) {
      if (name === '.git/refs/heads/main') branchHistory.set('.git/refs/heads/topic', bytes);
      else branchHistory.set(name, bytes);
    }
    branchHistory.set('.git/HEAD', encoder.encode('ref: refs/heads/topic\n'));
    const worktree = [tracked, ignored, file(topicName, 'working on topic\n'), file('scratch.txt', 'untracked')];
    function treeEntries(bytes) {
      const fields = decoder.decode(bytes).split('\0');
      assert.equal(fields.pop(), '');
      const entries = {};
      for (let i = 0; i < fields.length; i += 2) {
        const match = /^:[0-7]{6} [0-7]{6} ([a-f0-9]{40}) [a-f0-9]{40} ([AMD])$/.exec(fields[i]);
        assert.ok(match, fields[i]);
        entries[fields[i + 1]] = [match[2], match[1]];
      }
      return entries;
    }
    const zero = '0'.repeat(40);
    const branchChanges = await run([...branchHistory, ...worktree], [
      ['tree-diff', 'merge-base', 'main', 'topic'], ['tree-diff', 'since', 'main', 'topic'],
      ['tree-diff', 'worktree', 'main', 'HEAD'], ['diff-merge-base', 'main'],
    ]);
    assert.equal(branchChanges.metadata, null);
    assert.equal(branchChanges.worktree, null);
    assert.deepEqual(treeEntries(branchChanges.results[0]), { [topicName]: ['A', zero] });
    const direct = treeEntries(branchChanges.results[1]);
    assert.deepEqual(Object.keys(direct).sort(), [baseOnly[0], topicName]);
    assert.equal(direct[baseOnly[0]][0], 'D');
    assert.deepEqual(treeEntries(branchChanges.results[2]), { [topicName]: ['A', zero] });
    const branchPatch = decoder.decode(branchChanges.results[3]);
    assert.match(branchPatch, /\+working on topic/);
    assert.doesNotMatch(branchPatch, /only on main|scratch.txt|committed on topic/);
    const stagedEdit = await run([...branchHistory, ...worktree, file(path, 'staged edit\n')], [['stage', path]]);
    const undone = await run([...stagedEdit.metadata, ...worktree], [
      ['tree-diff', 'worktree', 'main', 'HEAD'], ['diff-merge-base', 'main'],
    ]);
    assert.equal(treeEntries(undone.results[0])[path], undefined);
    assert.ok(!decoder.decode(undone.results[1]).includes(path));
    const stagedAddition = file('staged.txt', 'addition');
    const stagedRepo = await run([...branchHistory, ...worktree, stagedAddition], [
      ['stage-deletion', path], ['stage', stagedAddition[0]],
    ]);
    const changedCopy = file(path, 'recreated\n');
    async function stagedComparison(copy, ignoreRules = ignored) {
      const entries = [...stagedRepo.metadata, ignoreRules, topicFile, stagedAddition];
      if (copy) entries.push(copy);
      return treeEntries((await run(entries, [['tree-diff', 'worktree', 'main', 'HEAD']])).results[0]);
    }
    const branchDeletion = await stagedComparison();
    assert.equal(branchDeletion[path][0], 'D');
    assert.equal(branchDeletion[path][1], createHash('sha1').update('blob 4\0one\n').digest('hex'));
    assert.deepEqual(branchDeletion[stagedAddition[0]], ['A', zero]);
    assert.equal((await stagedComparison(tracked))[path], undefined);
    assert.deepEqual((await stagedComparison(changedCopy))[path], ['M', branchDeletion[path][1]]);
    assert.deepEqual((await stagedComparison(changedCopy, file('.gitignore', '/source/\n')))[path], branchDeletion[path]);
    await assert.rejects(run([...branchHistory], [['tree-diff', 'merge-base', 'absent', 'topic']]), /Comparing Git revisions/);
    const independent = await run([baseOnly], [['init', 'isolated'], ['stage', baseOnly[0]], ['commit', ...identity, 'Separate root']]);
    const separateHistories = new Map([...independent.metadata.filter(([name]) => name.startsWith('.git/objects/') || name === '.git/refs/heads/isolated'), ...branchHistory]);
    await assert.rejects(run([...separateHistories], [['diff-merge-base', 'isolated']]), /Comparing Git revisions/);

    const branchReads = [];
    const branchMount = await folders.mount(folderFixture([
      ...stagedRepo.metadata, ignored, topicFile, stagedAddition, changedCopy,
      ['build/large.bin', new Uint8Array(17 * 1024 * 1024)],
    ], branchReads));
    const diskComparison = await mountedGit.requestSelectedFolder(branchMount, true, [
      ['tree-diff', 'worktree', 'main', 'HEAD'], ['diff-merge-base', 'main'],
    ]);
    assert.deepEqual(treeEntries(diskComparison.results[0]), await stagedComparison(changedCopy));
    assert.ok(branchReads.includes(path));
    assert.ok(!branchReads.includes('build/large.bin'));
    assert.equal(diskComparison.metadata, null);
    assert.equal(diskComparison.worktree, null);
  });

  const fullDiff = await mountedGit.requestSelectedFolder(snapshotPath, true, [['diff', 'head-worktree']]);
  assert.match(decoder.decode(fullDiff.results[0]), /\+Line edited outside the editor\./);
  const blameReads = [];
  const blameMount = await folders.mount(folderFixture([
    ...blameRepo, ['build/unrelated.bin', new Uint8Array(17 * 1024 * 1024)],
  ], blameReads));
  const diskLines = await mountedGit.requestSelectedFolder(blameMount, true, [
    ['blame-buffer', hunkPath, String(dirtyBlame.length)],
  ], dirtyBlame.slice());
  assert.deepEqual(blameRecords(diskLines.results[0]), blameRecords(dirtyLines.results[0]));
  const diskRevision = await mountedGit.requestSelectedFolder(blameMount, true, [['blame-revision', hunkPath, blameCommit]]);
  assert.deepEqual(blameRecords(diskRevision.results[0]), blamed);
  assert.deepEqual(new Set(blameReads.filter(name => !name.startsWith('.git/'))), new Set(['.mailmap', '.gitattributes']));

  const customMapReads = [];
  const customMap = blameRepo.map(([name, bytes]) => {
    if (name === '.mailmap') return ['authors/aliases', bytes];
    if (name === '.git/config') return [name, encoder.encode(decoder.decode(bytes) + '\n[mailmap]\nfile = authors/aliases\n')];
    return [name, bytes];
  });
  const mappedMount = await folders.mount(folderFixture(customMap, customMapReads));
  const mapped = await mountedGit.requestSelectedFolder(mappedMount, true, [['blame-revision', hunkPath, blameCommit]]);
  assert.deepEqual(blameRecords(mapped.results[0]), blamed);
  assert.ok(customMapReads.includes('authors/aliases'));

  const sourceBytes = encoder.encode(moved);
  const withExecutableIndex = await run(renameHead.metadata, [['set-index-text', newPath, 'true']], sourceBytes);
  const diskMode = folderFixture([...withExecutableIndex.metadata, [newPath, sourceBytes]], []);
  const executableMount = await folders.mount(diskMode);
  const modeStatus = await mountedGit.requestSelectedFolder(executableMount, true, [['diff', 'index-worktree']]);
  assert.equal(decoder.decode(modeStatus.results[0]), '');

});
