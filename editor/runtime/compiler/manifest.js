let manifest;

export function compilerManifest() {
  manifest ??= fetch(new URL('./manifest.json', import.meta.url), { cache: 'no-cache' }).then(response => {
    if (!response.ok) throw new Error('Could not load the compiler manifest.');
    return response.json();
  }).catch(error => {
    manifest = undefined;
    throw error;
  });
  return manifest;
}
