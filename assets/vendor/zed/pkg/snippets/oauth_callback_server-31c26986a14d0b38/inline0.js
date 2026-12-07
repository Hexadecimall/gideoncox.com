
export async function browserAwaitOAuthCallback(redirectUri) {
    if (!globalThis.zedBrowserAuth?.awaitOAuthCallback) {
        throw new Error('Browser OAuth callback helper is unavailable.');
    }
    return await globalThis.zedBrowserAuth.awaitOAuthCallback(redirectUri);
}
