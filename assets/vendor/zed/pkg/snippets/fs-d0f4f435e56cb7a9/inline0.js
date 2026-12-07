
export async function browserGitRequest(entries, operations, input, root, includeTree) {
    if (!globalThis.zedBrowserGit) throw new Error('Browser Git is unavailable.');
    const git = globalThis.zedBrowserGit;
    const { results, metadata, worktree } = root === undefined
        ? await git.request(entries, operations, input)
        : await git.requestSelectedFolder(root, includeTree, operations, input);
    return [results, metadata, worktree?.changed ?? null, worktree?.removed ?? null];
}
export async function browserGitHubPush(root, remoteUrl, branchName, remoteBranchName, force) {
    if (!globalThis.zedGitHub) throw new Error('GitHub integration is unavailable.');
    const res = await globalThis.zedGitHub.pushFromZed(root, remoteUrl, branchName, remoteBranchName, force);
    return [res?.stdout ?? '', res?.stderr ?? ''];
}
export async function browserGitHubPull(root, remoteUrl, branchName) {
    if (!globalThis.zedGitHub) throw new Error('GitHub integration is unavailable.');
    const res = await globalThis.zedGitHub.pullFromZed(root, remoteUrl, branchName);
    return [res?.stdout ?? '', res?.stderr ?? ''];
}
export async function browserGitHubFetch(root, remoteUrl) {
    if (!globalThis.zedGitHub) throw new Error('GitHub integration is unavailable.');
    const res = await globalThis.zedGitHub.fetchFromZed(root, remoteUrl);
    return [res?.stdout ?? '', res?.stderr ?? ''];
}
