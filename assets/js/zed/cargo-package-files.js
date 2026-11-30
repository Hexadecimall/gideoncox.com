// Recheck the inputs before each write. Roll back only edits that still match
// Cargo's output; a concurrent editor or another browser tab may have changed them.
export async function saveCargoPackage(fs, edits, interrupted) {
  const written = [];
  async function check(edit) {
    if (interrupted()) throw new Error('Cargo interrupted.');
    const [kind] = await fs('metadata', edit.path);
    if (edit.original === undefined && !kind) return;
    if (edit.original !== undefined && kind === 'f' && (await fs('read', edit.path))[0] === edit.original) return;
    throw new Error(edit.path + ' changed during package creation.');
  }
  for (const edit of edits) await check(edit);
  try {
    for (const edit of edits) {
      await check(edit);
      if (edit.directory) await fs('mkdir', edit.path, '0');
      else await fs('write', edit.path, edit.text);
      written.push(edit);
    }
  } catch (error) {
    for (const edit of written.reverse()) {
      try {
        if (edit.directory) await fs('remove', edit.path, '0', '1');
        else if ((await fs('read', edit.path))[0] === edit.text) {
          if (edit.original !== undefined) await fs('write', edit.path, edit.original);
          else await fs('remove', edit.path, '0', '0');
        }
      } catch { /* Keep files that have been edited or directories that are now in use. */ }
    }
    throw error;
  }
}
