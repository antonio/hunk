/**
 * Connects the mounted review to the session's active note store.
 *
 * The review's notes are synced with one store per review target: when the review opens, and
 * again whenever a reload or remount changes which review is shown or replaces the review
 * store, the previous sync stops listening and a new one restores that target's saved notes.
 * The active store is the last one a user extension registered. Without one, Hunk's built-in
 * store is used only when the user turned saving on (`save_notes` or `--save-notes`): saving
 * notes on the user's machine is opt-in, while installing a store extension is itself the
 * opt-in. Each sync's pending saves are registered on the extension registry, which waits for
 * them, within the shutdown bound, before the session exits.
 *
 * When the built-in store is in use, a session first forgets, in the background, the saved
 * reviews whose subject is gone — a removed worktree, deleted files, or a commit of the opened
 * repository that left every branch — so deleting a branch's worktree retires its notes without
 * any setting. It runs once per session and never touches the review being opened. The commit
 * question goes to the repository's VCS provider through `openCommitCheck`, which the app tier
 * supplies; without it only directories and files are checked.
 */
import { useEffect, useMemo } from "react";
import { reviewNoteStoreTarget } from "../../extensions/noteStoreTarget";
import type { AppBootstrap, ReloadContext } from "../../core/bootstrap";
import type { ReviewNoteRevision } from "../../core/review/noteRecords";
import type { ReviewStore } from "../../core/review/store";
import type {
  ExtensionNoteStore,
  ExtensionReviewNoteStoreTarget,
  ExtensionStoredReviewNoteRecord,
} from "../../extension-api/types";
import {
  appendArchivedNotes,
  attachBuiltInNoteArchiver,
  BUILT_IN_NOTE_STORE_ID,
  builtInNoteStoreDirectory,
  filterArchivedNotesByCommits,
  listArchivedNotesForRepo,
  removeGoneSavedReviews,
  type ArchivedReviewNote,
  type CommitCheck,
} from "../../extensions/default/core/notes";
import { createNoteStoreSync } from "../../extensions/noteStoreSync";
import type { ExtensionLoadResult, RegisteredNoteStore } from "../../extensions/types";

/** Registries whose session already pruned gone reviews; one pass per session is enough. */
const prunedRegistries = new WeakSet<object>();

/** Whether this is Hunk's own built-in store. */
function isBuiltInNoteStore(registered: RegisteredNoteStore) {
  return registered.origin === "bundled" && registered.store.id === BUILT_IN_NOTE_STORE_ID;
}

/** Whether a user extension, rather than Hunk itself, registered this store. */
function isUserNoteStore(registered: RegisteredNoteStore) {
  return registered.origin !== "bundled";
}

/**
 * The store a session syncs with: the last user-registered store, else Hunk's own when saving
 * is turned on, else none.
 */
function selectActiveNoteStore(
  stores: readonly RegisteredNoteStore[],
  saveNotes: boolean,
): RegisteredNoteStore | undefined {
  return (
    stores.filter(isUserNoteStore).at(-1) ??
    (saveNotes ? stores.filter((registered) => !isUserNoteStore(registered)).at(-1) : undefined)
  );
}

/** Name one registered store in messages. */
function noteStoreLabel({ store, extensionId }: RegisteredNoteStore) {
  return `${store.id} (extension ${extensionId})`;
}

/** Resolves the commit one stale note belongs to when archiving it. */
export type ArchivedNoteCommitResolver = (
  target: ExtensionReviewNoteStoreTarget,
  record: ExtensionStoredReviewNoteRecord,
) => Promise<ReviewNoteRevision | undefined>;

/** Lists the commits covered by a commit or comparison review, for loading archived notes. */
export type ReviewCoveredRevisionsReader = (
  target: ExtensionReviewNoteStoreTarget,
  context: ReloadContext,
) => Promise<readonly ReviewNoteRevision[]>;

/** Whether a review target names a commit or comparison that can surface archived notes. */
function isCommitOrComparisonTarget(target: ExtensionReviewNoteStoreTarget) {
  return (
    (target.operation === "show" && target.review?.kind === "commit") ||
    (target.operation === "vcs" && target.review?.kind === "comparison")
  );
}

/** Sync the mounted review's notes with the active note store, if one is registered. */
export function useNoteStoreSync({
  bootstrap,
  extensions,
  reviewStore,
  openCommitCheck,
  readHeadRevision,
  createArchiveCommitResolver,
  readReviewCommits,
}: {
  bootstrap: Pick<AppBootstrap, "input" | "reloadContext" | "review">;
  extensions?: ExtensionLoadResult;
  reviewStore: ReviewStore;
  /** Opens the check that decides whether reviewed commits of this session's repository are gone. */
  openCommitCheck?: (context: ReloadContext) => CommitCheck | undefined;
  /** Reads the repository's current head revision once per newly saved note batch. */
  readHeadRevision?: (context: ReloadContext) => Promise<ReviewNoteRevision | undefined>;
  /** Builds a cached commit resolver for one stale-note archive batch. */
  createArchiveCommitResolver?: (context: ReloadContext) => ArchivedNoteCommitResolver;
  /** Reads the commits covered by a single-commit or comparison review, to load archived notes. */
  readReviewCommits?: ReviewCoveredRevisionsReader;
}) {
  const target = useMemo(
    () => reviewNoteStoreTarget(bootstrap),
    [bootstrap.input, bootstrap.reloadContext, bootstrap.review],
  );
  const targetKey = target?.key;

  const saveNotes = bootstrap.input.options.saveNotes === true;

  // Say once per registry which store is in use when several extensions registered one.
  useEffect(() => {
    const stores = (extensions?.registry.noteStores ?? []).filter(isUserNoteStore);
    const active = stores.at(-1);
    if (!extensions || !active || stores.length < 2) return;
    extensions.context.notify(
      `Using note store ${noteStoreLabel(active)}; ignoring ${stores.slice(0, -1).map(noteStoreLabel).join(", ")}.`,
      "info",
    );
  }, [extensions]);

  // Retire saved reviews whose subject is gone, once per session, when Hunk's own store is used.
  useEffect(() => {
    const active = extensions && selectActiveNoteStore(extensions.registry.noteStores, saveNotes);
    if (!extensions || !active || !isBuiltInNoteStore(active)) return;
    if (prunedRegistries.has(extensions.registry)) return;
    prunedRegistries.add(extensions.registry);

    const commitCheck = openCommitCheck?.(bootstrap.reloadContext);
    void removeGoneSavedReviews(builtInNoteStoreDirectory(process.env), {
      ...(commitCheck ? { isCommitGone: commitCheck.isCommitGone } : {}),
      ...(targetKey !== undefined ? { keepKey: targetKey } : {}),
    })
      .catch((error: unknown) => {
        extensions.context.notify(
          `Hunk could not prune saved notes: ${error instanceof Error ? error.message : String(error)}`,
          "warning",
        );
      })
      .finally(() => commitCheck?.close());
  }, [extensions, saveNotes, targetKey, openCommitCheck, bootstrap.reloadContext]);

  useEffect(() => {
    const active = extensions && selectActiveNoteStore(extensions.registry.noteStores, saveNotes);
    if (!extensions || !active || !target) return;

    const storeLabel = noteStoreLabel(active);
    const builtInActive = isBuiltInNoteStore(active);
    const storeForSync: ExtensionNoteStore =
      builtInActive && readReviewCommits && target.repoRoot && isCommitOrComparisonTarget(target)
        ? {
            id: active.store.id,
            save: (saveTarget, records) => active.store.save(saveTarget, records),
            async load(loadTarget) {
              const direct = await active.store.load(loadTarget);
              try {
                const repoEntries = await listArchivedNotesForRepo(
                  builtInNoteStoreDirectory(process.env),
                  loadTarget.repoRoot!,
                );
                if (repoEntries.length === 0) return direct;
                const covered = await readReviewCommits(loadTarget, bootstrap.reloadContext);
                const archivedRecords = filterArchivedNotesByCommits(repoEntries, covered).map(
                  (entry) => entry.record,
                );
                if (archivedRecords.length === 0) return direct;
                const seen = new Set(direct.map((record) => record.note.id));
                return [
                  ...direct,
                  ...archivedRecords.filter((record) => !seen.has(record.note.id)),
                ];
              } catch (error) {
                extensions.context.notify(
                  `Hunk could not load archived notes: ${error instanceof Error ? error.message : String(error)}`,
                  "warning",
                );
                return direct;
              }
            },
          }
        : active.store;

    const sync = createNoteStoreSync({
      store: storeForSync,
      storeLabel,
      target,
      reviewStore,
      notify: (message, type) => extensions.context.notify(message, type),
      ...(builtInActive && readHeadRevision
        ? { readRevision: () => readHeadRevision(bootstrap.reloadContext) }
        : {}),
    });

    const detachArchiver = builtInActive
      ? attachBuiltInNoteArchiver(active.store, {
          async prepareArchive(noteIds) {
            await sync.loaded;
            await sync.flush();
            const resolveCommit = createArchiveCommitResolver?.(bootstrap.reloadContext);
            const archivedAt = new Date().toISOString();
            const entries: ArchivedReviewNote[] = [];
            for (const noteId of noteIds) {
              const record = sync.recordedRecord(noteId);
              if (!record) continue;
              const commit = resolveCommit ? await resolveCommit(target, record) : undefined;
              entries.push({
                record,
                archivedAt,
                sourceTarget: target,
                ...(commit ? { commit } : {}),
              });
            }
            return entries;
          },
          async commitArchive(entries) {
            await appendArchivedNotes(builtInNoteStoreDirectory(process.env), entries);
          },
        })
      : undefined;

    const flushes = extensions.registry.noteStoreFlushes;
    const flush = () => sync.flush();
    flushes.add(flush);
    return () => {
      detachArchiver?.();
      sync.dispose();
      // A save already running for this target still has to land before the session exits.
      void sync.flush().finally(() => flushes.delete(flush));
    };
    // The target object is rebuilt from its inputs; its key is what identifies the review.
  }, [
    extensions,
    reviewStore,
    saveNotes,
    targetKey,
    readHeadRevision,
    createArchiveCommitResolver,
    readReviewCommits,
    bootstrap.reloadContext,
  ]);
}
