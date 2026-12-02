// Rust navigation can return a Location, LocationLink, or workspace SymbolInformation.
export function sourceLocations(result) {
  const paths = new Set();
  for (const item of Array.isArray(result) ? result : [result]) {
    const uri = item?.targetUri ?? item?.uri ?? item?.location?.uri;
    if (typeof uri !== 'string' || !uri.startsWith('file:///')) continue;
    try {
      const path = decodeURIComponent(new URL(uri).pathname);
      if (!path.includes('\0') && !path.split('/').includes('..')) paths.add(path);
    } catch { /* Other server locations pass through unchanged. */ }
  }
  return paths;
}
