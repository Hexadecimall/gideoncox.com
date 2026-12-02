#include "git-wasi.h"
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

static const char *repository_path = "/repo";

int git_wasi_fail(const char *operation)
{
    const git_error *error = git_error_last();
    fprintf(stderr, "%s: %s\n", operation, error ? error->message : "Git operation failed");
    return 1;
}

void git_wasi_field(const char *value)
{
    if (value)
        fputs(value, stdout);
    fputc('\0', stdout);
}

static int index_paths(void)
{
    git_index *index = NULL;
    if (git_index_open(&index, "/repo/.git/index") < 0)
        return git_wasi_fail("Opening the Git index");
    int code = 0;
    for (size_t i = 0; i < git_index_entrycount(index); i++) {
        const git_index_entry *entry = git_index_get_byindex(index, i);
        if (entry->mode == GIT_FILEMODE_TREE) {
            code = 2;
            break;
        }
        git_wasi_field(entry->path);
    }
    git_index_free(index);
    return code;
}

static int list_remotes(git_repository *repo)
{
    git_strarray names = {0};
    int code = git_remote_list(&names, repo);
    for (size_t i = 0; code == 0 && i < names.count; i++) {
        git_remote *remote = NULL;
        code = git_remote_lookup(&remote, repo, names.strings[i]);
        if (code == 0) {
            git_wasi_field(names.strings[i]);
            git_wasi_field(git_remote_url(remote));
        }
        git_remote_free(remote);
    }
    git_strarray_dispose(&names);
    return code < 0 ? git_wasi_fail("Reading Git remotes") : 0;
}

static int branch_remote(git_repository *repo, const char *branch, int push)
{
    git_config *config = NULL;
    git_buf name = GIT_BUF_INIT;
    size_t key_size = strlen(branch) + sizeof("branch..pushremote");
    char *key = malloc(key_size);
    if (!key) {
        fputs("Could not allocate the Git branch name.\n", stderr);
        return 1;
    }

    int code = git_repository_config_snapshot(&config, repo);
    if (code == 0) {
        if (push) {
            snprintf(key, key_size, "branch.%s.pushremote", branch);
            code = git_config_get_string_buf(&name, config, key);
            if (code == GIT_ENOTFOUND)
                code = git_config_get_string_buf(&name, config, "remote.pushdefault");
        }
        if (!push || code == GIT_ENOTFOUND) {
            snprintf(key, key_size, "branch.%s.remote", branch);
            code = git_config_get_string_buf(&name, config, key);
        }
    }
    if (code == 0 && name.size)
        git_wasi_field(name.ptr);
    else if (code == 0 || code == GIT_ENOTFOUND)
        code = 2;
    git_buf_dispose(&name);
    git_config_free(config);
    free(key);
    return code < 0 ? git_wasi_fail("Reading the Git branch remote") : code;
}

static int add_remote(git_repository *repo, const char *name, const char *url)
{
    git_remote *remote = NULL;
    int code = git_remote_create(&remote, repo, name, url);
    git_remote_free(remote);
    return code < 0 ? git_wasi_fail("Adding the Git remote") : 0;
}

static int ignored_directories(git_repository *repo, int count, char **paths)
{
    for (int i = 0; i < count; i++) {
        int ignored;
        if (git_ignore_path_is_ignored(&ignored, repo, paths[i]) < 0)
            return git_wasi_fail("Checking ignored directories");
        if (ignored)
            git_wasi_field(paths[i]);
    }
    return 0;
}

static int status(git_repository *repo)
{
    git_status_options options;
    if (git_status_options_init(&options, GIT_STATUS_OPTIONS_VERSION) < 0)
        return git_wasi_fail("Preparing repository status");
    options.flags = GIT_STATUS_OPT_INCLUDE_UNTRACKED |
        GIT_STATUS_OPT_RECURSE_UNTRACKED_DIRS |
        GIT_STATUS_OPT_RENAMES_HEAD_TO_INDEX;

    git_status_list *entries = NULL;
    if (git_status_list_new(&entries, repo, &options) < 0)
        return git_wasi_fail("Reading repository status");

    for (size_t i = 0; i < git_status_list_entrycount(entries); i++) {
        const git_status_entry *entry = git_status_byindex(entries, i);
        const git_diff_delta *staged = entry->head_to_index;
        const git_diff_delta *unstaged = entry->index_to_workdir;
        const char *path = unstaged ? unstaged->new_file.path : staged->new_file.path;
        printf("%u", (unsigned)entry->status);
        fputc('\0', stdout);
        git_wasi_field(path);
        git_wasi_field(staged && staged->status == GIT_DELTA_RENAMED ? staged->old_file.path : NULL);
    }
    git_status_list_free(entries);
    return 0;
}

static int read_branch(git_repository *repo)
{
    git_reference *head = NULL;
    if (git_reference_lookup(&head, repo, "HEAD") < 0)
        return git_wasi_fail("Reading HEAD");
    const char *branch = git_reference_symbolic_target(head);
    git_wasi_field(branch);
    git_reference_free(head);

    git_oid commit;
    int code = git_reference_name_to_id(&commit, repo, "HEAD");
    if (code == GIT_ENOTFOUND) {
        git_wasi_field(NULL);
    } else if (code < 0) {
        return git_wasi_fail("Resolving HEAD");
    } else {
        char id[GIT_OID_HEXSZ + 1];
        git_oid_tostr(id, sizeof(id), &commit);
        git_wasi_field(id);
    }
    return 0;
}

static void emit_branch(const char *name, int is_head, git_commit *commit)
{
    git_wasi_field(name);
    git_wasi_field(is_head ? "1" : "0");
    if (!commit) {
        git_wasi_field(NULL);
        return;
    }
    char id[GIT_OID_HEXSZ + 1];
    git_wasi_field(git_oid_tostr(id, sizeof(id), git_commit_id(commit)));
    git_wasi_field(git_commit_summary(commit));
    printf("%" PRId64 "%c", (int64_t)git_commit_time(commit), 0);
    git_wasi_field(git_commit_author(commit)->name);
    git_wasi_field(git_commit_parentcount(commit) ? "1" : "0");
}

static int list_branches(git_repository *repo)
{
    git_branch_iterator *iterator = NULL;
    if (git_branch_iterator_new(&iterator, repo, GIT_BRANCH_ALL) < 0)
        return git_wasi_fail("Listing Git branches");
    git_reference *ref = NULL;
    git_branch_t category;
    int code;
    while ((code = git_branch_next(&ref, &category, iterator)) == 0) {
        git_object *commit = NULL;
        code = git_reference_peel(&commit, ref, GIT_OBJECT_COMMIT);
        if (code == 0)
            emit_branch(git_reference_name(ref), git_branch_is_head(ref) == 1, (git_commit *)commit);
        git_object_free(commit);
        git_reference_free(ref);
        if (code < 0)
            break;
    }
    git_branch_iterator_free(iterator);
    if (code != GIT_ITEROVER)
        return git_wasi_fail("Reading a Git branch");

    if (git_repository_head_unborn(repo) == 1) {
        git_reference *head = NULL;
        if (git_reference_lookup(&head, repo, "HEAD") < 0)
            return git_wasi_fail("Reading the new Git branch");
        emit_branch(git_reference_symbolic_target(head), 1, NULL);
        git_reference_free(head);
    } else if (git_repository_head_detached(repo) == 1) {
        git_object *head = NULL;
        if (git_revparse_single(&head, repo, "HEAD^{commit}") < 0)
            return git_wasi_fail("Reading detached HEAD");
        emit_branch("HEAD", 1, (git_commit *)head);
        git_object_free(head);
    }
    return 0;
}

static int show_commit(git_repository *repo, const char *revision)
{
    git_object *object = NULL;
    int code = git_revparse_single(&object, repo, revision);
    if (code == GIT_ENOTFOUND || code == GIT_EUNBORNBRANCH)
        return 2;
    if (code < 0)
        return git_wasi_fail("Resolving the commit");
    git_object *peeled = NULL;
    code = git_object_peel(&peeled, object, GIT_OBJECT_COMMIT);
    git_object_free(object);
    if (code < 0)
        return git_wasi_fail("Reading the commit");
    git_commit *commit = (git_commit *)peeled;
    char id[GIT_OID_HEXSZ + 1];
    const git_signature *author = git_commit_author(commit);
    git_wasi_field(git_oid_tostr(id, sizeof(id), git_commit_id(commit)));
    git_wasi_field(git_commit_message(commit));
    printf("%" PRId64 "%c", (int64_t)git_commit_time(commit), 0);
    git_wasi_field(author->email);
    git_wasi_field(author->name);
    git_commit_free(commit);
    return 0;
}

static int write_diff_statistics(git_diff *diff)
{
    for (size_t i = 0; i < git_diff_num_deltas(diff); i++) {
        git_patch *patch = NULL;
        if (git_patch_from_diff(&patch, diff, i) < 0)
            return git_wasi_fail("Reading a Git diff");
        if (!patch)
            continue;
        const git_diff_delta *delta = git_patch_get_delta(patch);
        if (!(delta->flags & GIT_DIFF_FLAG_BINARY)) {
            size_t added, deleted;
            if (git_patch_line_stats(NULL, &added, &deleted, patch) < 0) {
                git_patch_free(patch);
                return git_wasi_fail("Counting changed lines");
            }
            printf("%zu%c%zu%c", added, 0, deleted, 0);
            git_wasi_field(delta->new_file.path);
        }
        git_patch_free(patch);
    }
    return 0;
}

static int diff(git_repository *repo, const char *range, int statistics)
{
    git_object *base = NULL;
    git_diff *changes = NULL;
    git_buf text = GIT_BUF_INIT;
    int code = 0;
    if (!strcmp(range, "index-worktree")) {
        code = git_diff_index_to_workdir(&changes, repo, NULL, NULL);
    } else {
        code = git_revparse_single(&base, repo, "HEAD^{tree}");
        if (code == GIT_ENOTFOUND || code == GIT_EUNBORNBRANCH)
            code = 0;
        if (code == 0) {
            if (!strcmp(range, "head-index"))
                code = git_diff_tree_to_index(&changes, repo, (git_tree *)base, NULL, NULL);
            else
                code = git_diff_tree_to_workdir_with_index(&changes, repo, (git_tree *)base, NULL);
        }
    }
    if (code < 0) {
        code = git_wasi_fail("Creating a Git diff");
    } else if (statistics) {
        code = write_diff_statistics(changes);
    } else if (git_diff_to_buf(&text, changes, GIT_DIFF_FORMAT_PATCH) < 0) {
        code = git_wasi_fail("Printing a Git diff");
    } else if (text.size && fwrite(text.ptr, 1, text.size, stdout) != text.size) {
        code = 1;
    }
    git_buf_dispose(&text);
    git_diff_free(changes);
    git_object_free(base);
    return code;
}

static int write_blob(git_repository *repo, const git_oid *id, unsigned int mode)
{
    if (mode != GIT_FILEMODE_BLOB && mode != GIT_FILEMODE_BLOB_EXECUTABLE)
        return 2;
    git_blob *blob = NULL;
    if (git_blob_lookup(&blob, repo, id) < 0)
        return git_wasi_fail("Reading the Git object");
    size_t size = git_blob_rawsize(blob);
    int code = fwrite(git_blob_rawcontent(blob), 1, size, stdout) == size ? 0 : 1;
    git_blob_free(blob);
    return code;
}

static int read_blob(git_repository *repo, const char *hex)
{
    git_oid id;
    if (git_oid_fromstr(&id, hex) < 0)
        return git_wasi_fail("Reading the object ID");
    return write_blob(repo, &id, GIT_FILEMODE_BLOB);
}

static int resolve(git_repository *repo, const char *revision)
{
    git_object *object = NULL;
    int code = git_revparse_single(&object, repo, revision);
    if (code == GIT_ENOTFOUND || code == GIT_EUNBORNBRANCH)
        return 2;
    if (code < 0)
        return git_wasi_fail("Resolving the revision");
    char hex[GIT_OID_HEXSZ + 1];
    git_wasi_field(git_oid_tostr(hex, sizeof(hex), git_object_id(object)));
    git_object_free(object);
    return 0;
}

static int read_index(git_repository *repo, const char *path)
{
    git_index *index = NULL;
    if (git_repository_index(&index, repo) < 0)
        return git_wasi_fail("Opening the Git index");
    const git_index_entry *entry = git_index_get_bypath(index, path, 0);
    int code = entry ? write_blob(repo, &entry->id, entry->mode) : 2;
    git_index_free(index);
    return code;
}

static int read_tree(git_repository *repo, const char *revision, const char *path)
{
    git_object *object = NULL;
    int code = git_revparse_single(&object, repo, revision);
    if (code == GIT_ENOTFOUND || code == GIT_EUNBORNBRANCH)
        return 2;
    if (code < 0)
        return git_wasi_fail("Resolving the Git tree");
    git_object *tree = NULL;
    code = git_object_peel(&tree, object, GIT_OBJECT_TREE);
    git_object_free(object);
    if (code < 0)
        return git_wasi_fail("Reading the Git tree");
    git_tree_entry *entry = NULL;
    code = git_tree_entry_bypath(&entry, (git_tree *)tree, path);
    if (code == GIT_ENOTFOUND)
        code = 2;
    else if (code < 0)
        code = git_wasi_fail("Reading the committed file");
    else
        code = write_blob(repo, git_tree_entry_id(entry), git_tree_entry_filemode(entry));
    git_tree_entry_free(entry);
    git_object_free(tree);
    return code;
}

static int remove_index_path(git_index *index, const char *path)
{
    int code = git_index_remove_bypath(index, path);
    return code == GIT_ENOTFOUND ? 0 : code;
}

static int stage_content(git_repository *repo, const char *path, int executable)
{
    git_index *index = NULL;
    git_writestream *stream = NULL;
    git_index_entry entry = {0};
    entry.path = path;
    entry.mode = executable ? GIT_FILEMODE_BLOB_EXECUTABLE : GIT_FILEMODE_BLOB;

    int code = git_repository_index(&index, repo);
    if (code == 0)
        code = git_blob_create_from_stream(&stream, repo, path);
    while (code == 0) {
        char buffer[8192];
        size_t size = fread(buffer, 1, sizeof(buffer), stdin);
        if (!size)
            break;
        code = stream->write(stream, buffer, size);
    }
    if (code == 0 && ferror(stdin)) {
        fputs("Could not read the staged content.\n", stderr);
        code = 1;
    }
    if (code == 0) {
        code = git_blob_create_from_stream_commit(&entry.id, stream);
        stream = NULL;
    }
    if (code == 0) {
        code = git_index_conflict_remove(index, path);
        if (code == GIT_ENOTFOUND)
            code = 0;
    }
    if (code == 0)
        code = git_index_add(index, &entry);
    if (code == 0)
        code = git_index_write(index);
    if (stream)
        stream->free(stream);
    git_index_free(index);
    return code < 0 ? git_wasi_fail("Staging selected changes") : code;
}

static int restore_index_path(git_index *index, git_tree *tree, const char *path)
{
    git_tree_entry *entry = NULL;
    int code = tree ? git_tree_entry_bypath(&entry, tree, path) : GIT_ENOTFOUND;
    if (code == GIT_ENOTFOUND) {
        code = remove_index_path(index, path);
    } else if (code == 0) {
        git_index_entry baseline = {0};
        baseline.path = path;
        baseline.mode = git_tree_entry_filemode(entry);
        git_oid_cpy(&baseline.id, git_tree_entry_id(entry));
        code = git_index_add(index, &baseline);
    }
    git_tree_entry_free(entry);
    return code;
}

static int update_index(git_repository *repo, int count, char **changes)
{
    git_index *index = NULL;
    git_object *head_tree = NULL;
    int head_resolved = 0;
    int code = git_repository_index(&index, repo);
    for (int i = 0; code == 0 && i < count; i += 2) {
        const char *operation = changes[i];
        const char *path = changes[i + 1];
        if (!strcmp(operation, "stage")) {
            code = git_index_add_bypath(index, path);
        } else if (!strcmp(operation, "stage-deletion")) {
            code = remove_index_path(index, path);
        } else if (!strcmp(operation, "unstage")) {
            if (!head_resolved) {
                code = git_revparse_single(&head_tree, repo, "HEAD^{tree}");
                if (code == GIT_ENOTFOUND || code == GIT_EUNBORNBRANCH)
                    code = 0;
                head_resolved = 1;
            }
            if (code == 0)
                code = restore_index_path(index, (git_tree *)head_tree, path);
        } else {
            fputs("Invalid index operation.\n", stderr);
            code = 1;
        }
    }
    if (code == 0)
        code = git_index_write(index);
    git_object_free(head_tree);
    git_index_free(index);
    return code < 0 ? git_wasi_fail("Updating the Git index") : code;
}

static char *signed_message(const char *message, const git_signature *committer)
{
    git_message_trailer_array trailers = {0};
    if (git_message_trailers(&trailers, message) < 0)
        return NULL;
    const char *separator = trailers.count ? "\n" : "\n\n";
    git_message_trailer_array_free(&trailers);

    size_t length = strlen(message);
    while (length && (message[length - 1] == '\n' || message[length - 1] == '\r'))
        length--;
    const char *format = "Signed-off-by: %s <%s>";
    int line_length = snprintf(NULL, 0, format, committer->name, committer->email);
    if (line_length < 0 || length > SIZE_MAX - (size_t)line_length - 4)
        return NULL;
    char *result = malloc(length + line_length + 4);
    if (!result)
        return NULL;
    memcpy(result, message, length);
    size_t start = length + (length ? strlen(separator) : 0);
    memcpy(result + length, separator, start - length);
    snprintf(result + start, line_length + 1, format, committer->name, committer->email);
    size_t previous = length;
    while (previous && result[previous - 1] != '\n')
        previous--;
    if (length - previous == (size_t)line_length && !memcmp(result + previous, result + start, line_length))
        start = previous;
    result[start + line_length] = '\n';
    result[start + line_length + 1] = '\0';
    return result;
}

static int commit(git_repository *repo, const char *name, const char *email, const char *message,
    int option_count, char **options)
{
    int amend = 0, signoff = 0, allow_empty = 0;
    for (int i = 0; i < option_count; i++) {
        if (!strcmp(options[i], "--amend")) amend = 1;
        else if (!strcmp(options[i], "--signoff")) signoff = 1;
        else if (!strcmp(options[i], "--allow-empty")) allow_empty = 1;
        else {
            fputs("Unknown commit option.\n", stderr);
            return 1;
        }
    }
    if (git_repository_state(repo) != GIT_REPOSITORY_STATE_NONE) {
        fputs("Finish the current Git operation before committing.\n", stderr);
        return 1;
    }
    git_index *index = NULL;
    git_tree *tree = NULL;
    git_signature *author = NULL, *committer = NULL;
    git_commit *amend_parent = NULL;
    char *signed_text = NULL;
    const git_commit *parents[1] = { NULL };
    git_commit *parent = NULL;
    git_oid id;
    int code = 1;
    if (git_repository_index(&index, repo) < 0 || git_index_write_tree(&id, index) < 0 ||
        git_tree_lookup(&tree, repo, &id) < 0) {
        git_wasi_fail("Preparing the commit");
        goto done;
    }
    if ((*name || *email) && git_signature_now(&author, name, email) < 0) {
        git_wasi_fail("Reading the commit author");
        goto done;
    }
    if (git_signature_default(&committer, repo) < 0 &&
        (!author || git_signature_dup(&committer, author) < 0)) {
        git_wasi_fail("Set user.name and user.email in the Git configuration before committing");
        goto done;
    }
    int head = git_reference_name_to_id(&id, repo, "HEAD");
    if (head == 0) {
        if (git_commit_lookup(&parent, repo, &id) < 0) {
            git_wasi_fail("Reading the parent commit");
            goto done;
        }
        parents[0] = parent;
    } else if (head != GIT_ENOTFOUND && head != GIT_EUNBORNBRANCH) {
        git_wasi_fail("Resolving the parent commit");
        goto done;
    }
    if (amend && !parent) {
        fputs("There is no commit to amend.\n", stderr);
        goto done;
    }
    if (!allow_empty && !(amend && git_commit_parentcount(parent) > 1)) {
        const git_commit *base = parent;
        if (amend) {
            if (git_commit_parentcount(parent) && git_commit_parent(&amend_parent, parent, 0) < 0) {
                git_wasi_fail("Reading the amended commit's parent");
                goto done;
            }
            base = amend_parent;
        }
        if (base ? git_oid_equal(git_tree_id(tree), git_commit_tree_id(base)) : !git_tree_entrycount(tree)) {
            fputs("Stage changes before committing.\n", stderr);
            goto done;
        }
    }
    if (signoff) {
        signed_text = signed_message(message, committer);
        if (!signed_text) {
            fputs("Could not sign off the commit message.\n", stderr);
            goto done;
        }
        message = signed_text;
    }
    int written = amend
        ? git_commit_amend(&id, parent, "HEAD", author, committer, NULL, message, tree)
        : git_commit_create(&id, repo, "HEAD", author ? author : committer, committer, NULL,
            message, tree, parent ? 1 : 0, parents);
    if (written < 0) {
        git_wasi_fail("Writing the commit");
        goto done;
    }
    char hex[GIT_OID_HEXSZ + 1];
    git_wasi_field(git_oid_tostr(hex, sizeof(hex), &id));
    code = 0;
done:
    free(signed_text);
    git_commit_free(amend_parent);
    git_commit_free(parent);
    git_signature_free(committer);
    git_signature_free(author);
    git_tree_free(tree);
    git_index_free(index);
    return code;
}

int main(int argc, char **argv)
{
    if (argc < 2)
        return 1;
    if (git_libgit2_init() < 0)
        return git_wasi_fail("Starting Git");

    /* A WASI mapping copies bytes from disk. Keep pack lookups small even
       when a single repository pack contains years of unrelated history. */
    if (git_libgit2_opts(GIT_OPT_SET_MWINDOW_SIZE, (size_t)1024 * 1024) < 0 ||
        git_libgit2_opts(GIT_OPT_SET_MWINDOW_MAPPED_LIMIT, (size_t)8 * 1024 * 1024) < 0)
        return git_wasi_fail("Configuring Git pack reads");

    git_repository *repo = NULL;
    int code;
    if (!strcmp(argv[1], "index-paths") && argc == 2) {
        code = index_paths();
    } else if (!strcmp(argv[1], "init") && argc == 3) {
        git_repository_init_options options;
        code = git_repository_init_options_init(&options, GIT_REPOSITORY_INIT_OPTIONS_VERSION);
        if (code == 0) {
            options.initial_head = argv[2];
            code = git_repository_init_ext(&repo, repository_path, &options);
        }
        if (code < 0)
            code = git_wasi_fail("Initializing the repository");
    } else if (git_repository_open_ext(&repo, repository_path, GIT_REPOSITORY_OPEN_NO_SEARCH, NULL) < 0) {
        code = git_wasi_fail("Opening the repository");
    } else if (!strcmp(argv[1], "ignored-directories") && argc > 2) {
        code = ignored_directories(repo, argc - 2, argv + 2);
    } else if (!strcmp(argv[1], "status") && argc == 2) {
        code = status(repo);
    } else if (!strcmp(argv[1], "head") && argc == 2) {
        code = read_branch(repo);
    } else if (!strcmp(argv[1], "default-branch") && argc == 3 &&
        (!strcmp(argv[2], "true") || !strcmp(argv[2], "false"))) {
        code = git_wasi_default_branch(repo, !strcmp(argv[2], "true"));
    } else if (!strcmp(argv[1], "branches") && argc == 2) {
        code = list_branches(repo);
    } else if (!strcmp(argv[1], "remotes") && argc == 2) {
        code = list_remotes(repo);
    } else if (!strcmp(argv[1], "branch-remote") && argc == 4 &&
        (!strcmp(argv[3], "push") || !strcmp(argv[3], "fetch"))) {
        code = branch_remote(repo, argv[2], !strcmp(argv[3], "push"));
    } else if (!strcmp(argv[1], "remote-add") && argc == 4) {
        code = add_remote(repo, argv[2], argv[3]);
    } else if (!strcmp(argv[1], "remote-remove") && argc == 3) {
        code = git_remote_delete(repo, argv[2]) < 0 ? git_wasi_fail("Removing the Git remote") : 0;
    } else if (!strcmp(argv[1], "remotes-containing-head") && argc == 2) {
        code = git_wasi_remotes_containing_head(repo);
    } else if (!strcmp(argv[1], "reset") && argc == 4 &&
        (!strcmp(argv[2], "soft") || !strcmp(argv[2], "mixed"))) {
        code = git_wasi_reset(repo, argv[3], !strcmp(argv[2], "soft") ? GIT_RESET_SOFT : GIT_RESET_MIXED);
    } else if (!strcmp(argv[1], "switch-branch") && argc == 3) {
        code = git_wasi_switch_branch(repo, argv[2]);
    } else if (!strcmp(argv[1], "create-branch") && argc == 4) {
        code = git_wasi_create_branch(repo, argv[2], argv[3]);
    } else if (!strcmp(argv[1], "rename-branch") && argc == 4) {
        code = git_wasi_rename_branch(repo, argv[2], argv[3]);
    } else if (!strcmp(argv[1], "delete-branch") && argc == 5) {
        code = git_wasi_delete_branch(repo, argv[2], !strcmp(argv[3], "true"), !strcmp(argv[4], "true"));
    } else if (!strcmp(argv[1], "show") && argc == 3) {
        code = show_commit(repo, argv[2]);
    } else if (!strcmp(argv[1], "history") && argc == 5 &&
        (!strcmp(argv[2], "all") || !strcmp(argv[2], "branch") || !strcmp(argv[2], "revision") || !strcmp(argv[2], "path"))) {
        code = git_wasi_history(repo, argv[2], argv[3], argv[4]);
    } else if (!strcmp(argv[1], "search-commits") && argc == 6 &&
        (!strcmp(argv[2], "all") || !strcmp(argv[2], "branch") || !strcmp(argv[2], "revision") || !strcmp(argv[2], "path")) &&
        (!strcmp(argv[4], "hash") || !strcmp(argv[4], "ignore-case") || !strcmp(argv[4], "literal"))) {
        code = git_wasi_search(repo, argv[2], argv[3], argv[4], argv[5]);
    } else if (!strcmp(argv[1], "blame-revision") && argc == 4) {
        code = git_wasi_blame(repo, argv[2], argv[3], 0);
    } else if (!strcmp(argv[1], "blame-buffer") && argc == 4) {
        char *end;
        unsigned long length = strtoul(argv[3], &end, 10);
        if (end == argv[3] || *end || length > 16 * 1024 * 1024) {
            fputs("Invalid Git blame input size.\n", stderr);
            code = 1;
        } else {
            code = git_wasi_blame(repo, argv[2], NULL, length);
        }
    } else if (!strcmp(argv[1], "read-commit") && argc == 3) {
        code = git_wasi_raw_commit(repo, argv[2]);
    } else if (!strcmp(argv[1], "commit-files") && argc == 4) {
        code = git_wasi_commit_files(repo, argv[2], !strcmp(argv[3], "true"));
    } else if (argc == 5 && !strcmp(argv[1], "tree-diff") &&
        (!strcmp(argv[2], "index-deletions") || !strcmp(argv[2], "worktree") || !strcmp(argv[2], "merge-base") || !strcmp(argv[2], "since"))) {
        code = git_wasi_branch_diff(repo, argv[2], argv[3], argv[4], 0);
    } else if (argc == 3 && !strcmp(argv[1], "diff-merge-base")) {
        code = git_wasi_branch_diff(repo, "worktree", argv[2], "HEAD", 1);
    } else if (argc == 3 && (!strcmp(argv[1], "diff") || !strcmp(argv[1], "diff-stat")) &&
        (!strcmp(argv[2], "head-index") || !strcmp(argv[2], "head-worktree") || !strcmp(argv[2], "index-worktree"))) {
        code = diff(repo, argv[2], !strcmp(argv[1], "diff-stat"));
    } else if (!strcmp(argv[1], "read-index") && argc == 3) {
        code = read_index(repo, argv[2]);
    } else if (!strcmp(argv[1], "read-head") && argc == 3) {
        code = read_tree(repo, "HEAD", argv[2]);
    } else if (!strcmp(argv[1], "read-tree") && argc == 4) {
        code = read_tree(repo, argv[2], argv[3]);
    } else if (!strcmp(argv[1], "read-blob") && argc == 3) {
        code = read_blob(repo, argv[2]);
    } else if (!strcmp(argv[1], "resolve") && argc == 3) {
        code = resolve(repo, argv[2]);
    } else if (argc == 3 && (!strcmp(argv[1], "stage") || !strcmp(argv[1], "stage-deletion") || !strcmp(argv[1], "unstage"))) {
        code = update_index(repo, 2, argv + 1);
    } else if (!strcmp(argv[1], "update-index") && argc >= 4 && argc % 2 == 0) {
        code = update_index(repo, argc - 2, argv + 2);
    } else if (!strcmp(argv[1], "set-index-text") && argc == 4 &&
        (!strcmp(argv[3], "true") || !strcmp(argv[3], "false"))) {
        code = stage_content(repo, argv[2], !strcmp(argv[3], "true"));
    } else if (!strcmp(argv[1], "commit") && argc >= 5 && argc <= 8) {
        code = commit(repo, argv[2], argv[3], argv[4], argc - 5, argv + 5);
    } else if (!strcmp(argv[1], "stash-list") && argc == 2) {
        code = git_wasi_stash_list(repo);
    } else if (!strcmp(argv[1], "stash-save") && argc >= 3) {
        code = git_wasi_stash_save(repo, 0, argv[2], argc - 3, argv + 3);
    } else if (!strcmp(argv[1], "stash-staged") && argc == 3) {
        code = git_wasi_stash_save(repo, 1, argv[2], 0, NULL);
    } else if (argc == 3 && (!strcmp(argv[1], "stash-pop") ||
        !strcmp(argv[1], "stash-apply") || !strcmp(argv[1], "stash-drop"))) {
        code = git_wasi_stash_restore(repo, argv[1], argv[2]);
    } else {
        fputs("Unknown browser Git operation\n", stderr);
        code = 1;
    }
    git_repository_free(repo);
    git_libgit2_shutdown();
    return code;
}
