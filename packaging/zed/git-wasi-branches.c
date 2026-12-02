#include "git-wasi.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int check_branch_name(const char *name)
{
    int valid;
    return name[0] != '-' && git_branch_name_is_valid(&valid, name) == 0 && valid;
}

static int remote_default(git_repository *repo, const char *head_name, const char *prefix)
{
    git_reference *head = NULL, *target = NULL;
    int found = 0;
    if (git_reference_lookup(&head, repo, head_name) == 0 &&
        git_reference_type(head) == GIT_REFERENCE_SYMBOLIC &&
        git_reference_resolve(&target, head) == 0) {
        const char *name = git_reference_name(target);
        size_t length = strlen(prefix);
        if (!strncmp(name, prefix, length) && name[length]) {
            git_wasi_field(name + length);
            found = 1;
        }
    }
    git_reference_free(target);
    git_reference_free(head);
    return found;
}

int git_wasi_default_branch(git_repository *repo, int include_remote)
{
    if (remote_default(repo, "refs/remotes/upstream/HEAD", include_remote ? "refs/remotes/" : "refs/remotes/upstream/") ||
        remote_default(repo, "refs/remotes/origin/HEAD", include_remote ? "refs/remotes/" : "refs/remotes/origin/"))
        return 0;

    git_config *config = NULL;
    const char *configured = NULL;
    if (git_repository_config_snapshot(&config, repo) == 0)
        git_config_get_string(&configured, config, "init.defaultbranch");
    const char *candidates[] = { configured, "main", "master" };
    for (size_t i = 0; i < sizeof(candidates) / sizeof(candidates[0]); i++) {
        git_reference *branch = NULL;
        if (candidates[i] && git_branch_lookup(&branch, repo, candidates[i], GIT_BRANCH_LOCAL) == 0) {
            git_wasi_field(candidates[i]);
            git_reference_free(branch);
            break;
        }
    }
    git_config_free(config);
    return 0;
}

static int check_switch_state(git_repository *repo)
{
    if (git_repository_state(repo) == GIT_REPOSITORY_STATE_NONE)
        return 0;
    fputs("Finish the current Git operation before switching branches.\n", stderr);
    return 1;
}

static int switch_to(git_repository *repo, git_reference *target)
{
    git_reference *head = NULL;
    int code = git_repository_head(&head, repo);
    if (code == 0 && git_oid_equal(git_reference_target(head), git_reference_target(target)))
        goto set_head;
    if (code < 0 && code != GIT_EUNBORNBRANCH && code != GIT_ENOTFOUND)
        goto done;
    git_object *commit = NULL;
    code = git_reference_peel(&commit, target, GIT_OBJECT_COMMIT);
    if (code == 0) {
        git_checkout_options options;
        code = git_checkout_options_init(&options, GIT_CHECKOUT_OPTIONS_VERSION);
        if (code == 0) {
            options.checkout_strategy =
                GIT_CHECKOUT_SAFE | GIT_CHECKOUT_RECREATE_MISSING | GIT_CHECKOUT_DONT_OVERWRITE_IGNORED;
            code = git_checkout_tree(repo, commit, &options);
        }
    }
    git_object_free(commit);
    if (code < 0)
        goto done;
set_head:
    code = git_repository_set_head(repo, git_reference_name(target));
done:
    git_reference_free(head);
    return code;
}

int git_wasi_switch_branch(git_repository *repo, const char *name)
{
    if (check_switch_state(repo))
        return 1;
    git_reference *target = NULL;
    git_reference *remote = NULL;
    git_reference *resolved = NULL;
    git_object *commit = NULL;
    int code = git_branch_lookup(&target, repo, name, GIT_BRANCH_LOCAL);
    if (code == GIT_ENOTFOUND) {
        code = git_branch_lookup(&remote, repo, name, GIT_BRANCH_REMOTE);
        if (code == 0)
            code = git_reference_resolve(&resolved, remote);
        if (code < 0)
            goto done;
        const char *tracking = git_reference_shorthand(resolved);
        const char *separator = strchr(tracking, '/');
        if (!separator || !check_branch_name(separator + 1)) {
            fputs("Invalid Git remote tracking branch.\n", stderr);
            code = 1;
            goto done;
        }
        const char *local_name = separator + 1;
        code = git_branch_lookup(&target, repo, local_name, GIT_BRANCH_LOCAL);
        if (code == GIT_ENOTFOUND) {
            code = git_reference_peel(&commit, resolved, GIT_OBJECT_COMMIT);
            if (code == 0)
                code = git_branch_create(&target, repo, local_name, (git_commit *)commit, 0);
        }
        if (code == 0)
            code = git_branch_set_upstream(target, tracking);
    }
    if (code == 0)
        code = switch_to(repo, target);
done:
    git_object_free(commit);
    git_reference_free(resolved);
    git_reference_free(remote);
    git_reference_free(target);
    return code < 0 ? git_wasi_fail("Switching Git branches") : code;
}

int git_wasi_create_branch(git_repository *repo, const char *name, const char *base)
{
    if (check_switch_state(repo))
        return 1;
    if (!check_branch_name(name)) {
        fputs("Invalid Git branch name.\n", stderr);
        return 1;
    }

    git_object *object = NULL;
    git_object *commit = NULL;
    git_reference *branch = NULL;
    int code = git_revparse_single(&object, repo, *base ? base : "HEAD");
    const int unborn = !*base && (code == GIT_EUNBORNBRANCH || code == GIT_ENOTFOUND) &&
        git_repository_head_unborn(repo) == 1;
    if (unborn) {
        code = git_branch_lookup(&branch, repo, name, GIT_BRANCH_LOCAL);
        git_reference_free(branch);
        if (code == 0) {
            fprintf(stderr, "A branch named '%s' already exists.\n", name);
            return 1;
        }
        if (code != GIT_ENOTFOUND)
            return git_wasi_fail("Checking the Git branch name");
        const char prefix[] = "refs/heads/";
        char *ref = malloc(sizeof(prefix) + strlen(name));
        if (!ref) {
            fputs("Could not allocate the Git branch name.\n", stderr);
            return 1;
        }
        memcpy(ref, prefix, sizeof(prefix) - 1);
        strcpy(ref + sizeof(prefix) - 1, name);
        code = git_repository_set_head(repo, ref);
        free(ref);
        branch = NULL;
    } else {
        if (code == 0)
            code = git_object_peel(&commit, object, GIT_OBJECT_COMMIT);
        if (code == 0)
            code = git_branch_create(&branch, repo, name, (git_commit *)commit, 0);
        if (code == 0)
            code = switch_to(repo, branch);
    }
    git_reference_free(branch);
    git_object_free(commit);
    git_object_free(object);
    return code < 0 ? git_wasi_fail("Creating the Git branch") : code;
}

int git_wasi_rename_branch(git_repository *repo, const char *name, const char *new_name)
{
    if (!check_branch_name(new_name)) {
        fputs("Invalid Git branch name.\n", stderr);
        return 1;
    }
    git_reference *old = NULL;
    git_reference *renamed = NULL;
    int code = git_branch_lookup(&old, repo, name, GIT_BRANCH_LOCAL);
    if (code == 0)
        code = git_branch_move(&renamed, old, new_name, 0);
    git_reference_free(renamed);
    git_reference_free(old);
    return code < 0 ? git_wasi_fail("Renaming the Git branch") : 0;
}

static int check_merged(git_repository *repo, git_reference *branch)
{
    git_reference *base = NULL;
    int code = git_branch_upstream(&base, branch);
    if (code == GIT_ENOTFOUND)
        code = git_repository_head(&base, repo);
    if (code == GIT_ENOTFOUND || code == GIT_EUNBORNBRANCH)
        return 0;
    if (code < 0)
        return code;
    git_reference *resolved = NULL;
    code = git_reference_resolve(&resolved, base);
    if (code == 0) {
        const git_oid *tip = git_reference_target(branch);
        const git_oid *base_oid = git_reference_target(resolved);
        code = git_oid_equal(base_oid, tip) ? 1 : git_graph_descendant_of(repo, base_oid, tip);
    }
    git_reference_free(resolved);
    git_reference_free(base);
    return code;
}

int git_wasi_delete_branch(git_repository *repo, const char *name, int remote, int force)
{
    git_reference *branch = NULL;
    int code = git_branch_lookup(&branch, repo, name, remote ? GIT_BRANCH_REMOTE : GIT_BRANCH_LOCAL);
    if (code == 0 && !remote && !force) {
        code = check_merged(repo, branch);
        if (code == 0) {
            fprintf(stderr, "Branch '%s' is not fully merged.\n", name);
            code = 1;
        } else if (code == 1) {
            code = 0;
        }
    }
    if (code == 0)
        code = git_branch_delete(branch);
    git_reference_free(branch);
    return code < 0 ? git_wasi_fail("Deleting the Git branch") : code;
}

int git_wasi_remotes_containing_head(git_repository *repo)
{
    git_reference *head = NULL;
    int code = git_repository_head(&head, repo);
    if (code == GIT_EUNBORNBRANCH || code == GIT_ENOTFOUND)
        return 0;
    git_branch_iterator *branches = NULL;
    if (code == 0)
        code = git_branch_iterator_new(&branches, repo, GIT_BRANCH_REMOTE);
    git_reference *branch = NULL;
    git_branch_t type;
    while (code == 0 && (code = git_branch_next(&branch, &type, branches)) == 0) {
        const char *name = git_reference_shorthand(branch);
        const size_t len = strlen(name);
        if (len < 5 || strcmp(name + len - 5, "/HEAD")) {
            git_reference *resolved = NULL;
            code = git_reference_resolve(&resolved, branch);
            if (code == 0) {
                const git_oid *tip = git_reference_target(resolved);
                const git_oid *commit = git_reference_target(head);
                int contains = git_oid_equal(tip, commit) ? 1 : git_graph_descendant_of(repo, tip, commit);
                if (contains < 0)
                    code = contains;
                else if (contains)
                    git_wasi_field(name);
            }
            git_reference_free(resolved);
        }
        git_reference_free(branch);
    }
    git_branch_iterator_free(branches);
    git_reference_free(head);
    return code == GIT_ITEROVER ? 0 : git_wasi_fail("Checking remote branches for this commit");
}

int git_wasi_reset(git_repository *repo, const char *revision, git_reset_t mode)
{
    git_annotated_commit *target = NULL;
    git_reference *head = NULL;
    git_reference *original = NULL;
    int code = git_annotated_commit_from_revspec(&target, repo, revision);
    if (code == 0) {
        code = git_repository_head(&head, repo);
        if (code == GIT_EUNBORNBRANCH)
            code = 0;
    }
    if (code == 0)
        code = git_reset_from_annotated(repo, target, mode, NULL);
    if (code == 0 && head)
        code = git_reference_create(&original, repo, "ORIG_HEAD", git_reference_target(head), 1, NULL);
    else if (code == 0) {
        code = git_reference_remove(repo, "ORIG_HEAD");
        if (code == GIT_ENOTFOUND)
            code = 0;
    }
    git_reference_free(original);
    git_reference_free(head);
    git_annotated_commit_free(target);
    return code < 0 ? git_wasi_fail("Resetting the commit") : 0;
}
