
export function disconnectLocalProject() { globalThis.zedHost?.disconnect().catch(error => console.error(error)); }
export function githubCurrentUserJson() { return globalThis.zedGitHub?.currentUserJson?.() || ''; }
export function githubAction(name) {
  const gh = globalThis.zedGitHub;
  if (!gh) return;
  if (name === 'signin') gh.openSignInDialog();
  else if (name === 'signout') gh.signOut();
  else if (name === 'clone') gh.openCloneDialog();
  else if (name === 'fork') gh.openForkDialog();
  else if (name === 'commit') gh.openCommitPushDialog();
  else if (name === 'prs') gh.openPullRequestsDialog();
  else if (name === 'create_pr') gh.openPullRequestsDialog('', true);
  else if (name === 'close') gh.openCloseRepoDialog();
  else if (name === 'proxy') globalThis.zedBrowserAuth?.openProxyConfigDialog?.();
}
