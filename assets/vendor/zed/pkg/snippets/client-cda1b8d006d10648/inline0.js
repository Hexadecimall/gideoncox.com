
export async function browserAwaitZedSignIn(authorizeUrl) {
    if (!globalThis.zedBrowserAuth?.awaitZedSignIn) {
        throw new Error('Browser Zed sign-in helper is unavailable.');
    }
    return await globalThis.zedBrowserAuth.awaitZedSignIn(authorizeUrl);
}
