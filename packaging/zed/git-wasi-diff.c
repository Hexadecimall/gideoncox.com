#include "git-wasi.h"
#include <stdio.h>
#include <string.h>

static int resolve_commit(git_commit **commit, git_repository *repo, const char *revision)
{
    git_object *object = NULL;
    int code = git_revparse_single(&object, repo, revision);
    if (!code)
        code = git_object_peel((git_object **)commit, object, GIT_OBJECT_COMMIT);
    git_object_free(object);
    return code;
}

// After a staged deletion, the file may still exist as an untracked copy.
// Desktop Zed compares that copy with the original blob in its branch view.
static char recreated_status(git_repository *repo, git_index *index, const git_diff_delta *delta, git_oid *new_id)
{
    int ignored = 0;
    const char *path = delta->old_file.path;
    if (git_index_get_bypath(index, path, 0) || git_ignore_path_is_ignored(&ignored, repo, path) < 0 || ignored)
        return 'D';
    if (git_repository_hashfile(new_id, repo, path, GIT_OBJECT_BLOB, path) < 0)
        return 'D';
    // The browser worktree contains regular, non-executable files.
    return delta->old_file.mode == GIT_FILEMODE_BLOB && git_oid_equal(new_id, &delta->old_file.id) ? 0 : 'M';
}

static int write_tree_diff(git_repository *repo, git_diff *changes, int worktree)
{
    git_index *index = NULL;
    if (worktree && git_repository_index(&index, repo) < 0)
        return -1;
    for (size_t i = 0; i < git_diff_num_deltas(changes); i++) {
        const git_diff_delta *delta = git_diff_get_delta(changes, i);
        git_oid new_id = delta->new_file.id;
        unsigned int new_mode = delta->new_file.mode;
        char status = git_diff_status_char(delta->status);
        // A staged edit can be reversed in the worktree. libgit2 merges the
        // two deltas before reading the final blob, leaving a modified entry.
        if (worktree && status == 'M' && delta->old_file.mode == new_mode) {
            const char *path = delta->new_file.path;
            int known = (delta->new_file.flags & GIT_DIFF_FLAG_VALID_ID) ||
                git_repository_hashfile(&new_id, repo, path, GIT_OBJECT_BLOB, path) == 0;
            if (known && git_oid_equal(&new_id, &delta->old_file.id))
                continue;
        }
        if (worktree && status == 'D') {
            status = recreated_status(repo, index, delta, &new_id);
            if (!status)
                continue;
            if (status == 'M')
                new_mode = GIT_FILEMODE_BLOB;
        }
        char old_hex[GIT_OID_HEXSZ + 1], new_hex[GIT_OID_HEXSZ + 1];
        printf(":%06o %06o %s %s %c", (unsigned int)delta->old_file.mode, new_mode,
            git_oid_tostr(old_hex, sizeof(old_hex), &delta->old_file.id),
            git_oid_tostr(new_hex, sizeof(new_hex), &new_id), status);
        fputc('\0', stdout);
        git_wasi_field(delta->new_file.path);
    }
    git_index_free(index);
    return 0;
}

int git_wasi_branch_diff(git_repository *repo, const char *mode, const char *base_ref, const char *head_ref, int patch)
{
    int worktree = !strcmp(mode, "worktree");
    int index_deletions = !strcmp(mode, "index-deletions");
    git_commit *base = NULL, *head = NULL, *ancestor = NULL;
    git_tree *before = NULL, *after = NULL;
    git_diff *changes = NULL;
    git_buf output = GIT_BUF_INIT;
    git_diff_options options;
    int code = git_diff_options_init(&options, GIT_DIFF_OPTIONS_VERSION);
    if (!code)
        code = resolve_commit(&base, repo, base_ref);
    if (!code)
        code = resolve_commit(&head, repo, head_ref);
    if (!code && strcmp(mode, "since")) {
        git_oid id;
        code = git_merge_base(&id, repo, git_commit_id(base), git_commit_id(head));
        if (!code)
            code = git_commit_lookup(&ancestor, repo, &id);
    }
    if (!code)
        code = git_commit_tree(&before, ancestor ? ancestor : base);
    if (!code && !worktree && !index_deletions)
        code = git_commit_tree(&after, head);
    if (!code) {
        options.flags |= GIT_DIFF_INCLUDE_TYPECHANGE;
        if (index_deletions)
            code = git_diff_tree_to_index(&changes, repo, before, NULL, &options);
        else if (worktree)
            code = git_diff_tree_to_workdir_with_index(&changes, repo, before, &options);
        else
            code = git_diff_tree_to_tree(&changes, repo, before, after, &options);
    }
    if (!code && patch) {
        code = git_diff_to_buf(&output, changes, GIT_DIFF_FORMAT_PATCH);
        if (!code && output.size)
            fwrite(output.ptr, 1, output.size, stdout);
    } else if (!code && index_deletions) {
        for (size_t i = 0; i < git_diff_num_deltas(changes); i++) {
            const git_diff_delta *delta = git_diff_get_delta(changes, i);
            if (delta->status == GIT_DELTA_DELETED)
                git_wasi_field(delta->old_file.path);
        }
    } else if (!code) {
        code = write_tree_diff(repo, changes, worktree);
    }
    if (code < 0)
        code = git_wasi_fail("Comparing Git revisions");
    git_buf_dispose(&output);
    git_diff_free(changes);
    git_tree_free(after);
    git_tree_free(before);
    git_commit_free(ancestor);
    git_commit_free(head);
    git_commit_free(base);
    return code;
}
