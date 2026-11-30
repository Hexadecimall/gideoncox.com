
export function mountedHostRoot() { return globalThis.zedHost?.root() ?? null; }
async function hostFs(operation, args) {
    const host = globalThis.zedHost;
    if (!host?.connected()) throw new Error('Local project is disconnected');
    return host.fs(operation, args);
}
export async function hostFsRequest(operation, json) {
    const result = await hostFs(operation, JSON.parse(json));
    return JSON.stringify(result ?? null);
}
export function hostReadFile(path) {
    return hostFs('read', { path });
}
export function hostWriteFile(path, data) {
    return hostFs('write', { path, data });
}
