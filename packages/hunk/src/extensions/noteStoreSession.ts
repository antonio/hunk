/**
 * Coordinates one review session's active note store across reloads and surfaces.
 *
 * Shared by the terminal review hook (`ui/hooks/useNoteStoreSync.ts`) and headless `--web`
 * reviews (`app/session/headlessReviewRunner.ts`) so store selection, multi-store notices,
 * background startup pruning, built-in archive handoff, and commit-range archived-note loading
 * follow one set of rules everywhere. Renderer-free.
 */
import type { AppBootstrap, ReloadContext } from "../core/bootstrap";
import type { ReviewNoteRevision } from "../core/review/noteRecords";
import type { ReviewStore } from "../core/review/store";
import type {
  ExtensionNoteStore,
  ExtensionNotifyType,
  ExtensionReviewNoteStoreTarget,
  ExtensionStoredReviewNoteRecord,
} from "../extension-api/types";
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
} from "./default/core/notes";
import { createNoteStoreSync, type NoteStoreSync } from "./noteStoreSync";
import { reviewNoteStoreTarget } from "./noteStoreTarget";
import type { ExtensionLoadResult, RegisteredNoteStore } from "./types";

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

/** Host-supplied VCS and notification callbacks for one note-store session controller. */
export interface NoteStoreSessionOptions {
  /** Environment used to locate Hunk's built-in store directory; defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Surface a warning or info notice to the user (toast in TUI, stderr in headless `--web`). */
  notify?: (message: string, type: ExtensionNotifyType, extensions: ExtensionLoadResult) => void;
  /** Opens the check that decides whether reviewed commits of this session's repository are gone. */
  openCommitCheck?: (context: ReloadContext) => CommitCheck | undefined;
  /** Reads the repository's current head revision once per newly saved note batch. */
  readHeadRevision?: (context: ReloadContext) => Promise<ReviewNoteRevision | undefined>;
  /** Builds a cached commit resolver for one stale-note archive batch. */
  createArchiveCommitResolver?: (context: ReloadContext) => ArchivedNoteCommitResolver;
  /** Reads the commits covered by a single-commit or comparison review, to load archived notes. */
  readReviewCommits?: ReviewCoveredRevisionsReader;
}

/** One mounted review state passed to `NoteStoreSessionController.sync`. */
export interface NoteStoreSessionSnapshot {
  bootstrap: Pick<AppBootstrap, "input" | "reloadContext" | "review">;
  extensions?: ExtensionLoadResult;
  reviewStore: ReviewStore;
}

/** Manages the active note-store sync across review reloads and shutdown. */
export interface NoteStoreSessionController {
  /** Reconcile the active store sync with the currently mounted review. */
  sync(snapshot: NoteStoreSessionSnapshot): void;
  /** Dispose the active sync and wait for any pending load/save to settle. */
  stop(): Promise<void>;
}

/** Registries that already reported multiple user stores; one notice per registry is enough. */
const notifiedMultiStoreRegistries = new WeakSet<object>();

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

/** Whether a review target names a commit or comparison that can surface archived notes. */
function isCommitOrComparisonTarget(target: ExtensionReviewNoteStoreTarget) {
  return (
    (target.operation === "show" && target.review?.kind === "commit") ||
    (target.operation === "vcs" && target.review?.kind === "comparison")
  );
}

/** Running state for one active review target's note-store sync. */
interface ActiveNoteStoreSession {
  extensions: ExtensionLoadResult;
  reviewStore: ReviewStore;
  saveNotes: boolean;
  targetKey: string;
  sync: NoteStoreSync;
  detachArchiver?: () => void;
  flush: () => Promise<void>;
}

/** Create one renderer-free controller that syncs a review session with its active note store. */
export function createNoteStoreSessionController(
  options: NoteStoreSessionOptions = {},
): NoteStoreSessionController {
  const resolveEnv = () => options.env ?? process.env;
  const emitNotice = (
    message: string,
    type: ExtensionNotifyType,
    extensions: ExtensionLoadResult,
  ) => {
    if (options.notify) {
      options.notify(message, type, extensions);
    } else {
      extensions.context.notify(message, type);
    }
  };

  let activeSession: ActiveNoteStoreSession | undefined;

  /** Stop the current sync while ensuring any in-flight save still finishes. */
  const teardownActive = async (waitForLoaded: boolean) => {
    const previous = activeSession;
    if (!previous) return;
    activeSession = undefined;
    previous.detachArchiver?.();
    if (waitForLoaded) {
      await previous.sync.loaded;
    }
    previous.sync.dispose();
    const flushes = previous.extensions.registry.noteStoreFlushes;
    try {
      await previous.sync.flush();
    } finally {
      flushes.delete(previous.flush);
    }
  };

  return {
    sync({ bootstrap, extensions, reviewStore }) {
      const target = reviewNoteStoreTarget(bootstrap);
      const targetKey = target?.key;
      const saveNotes = bootstrap.input.options.saveNotes === true;

      // Say once per registry which store is in use when several user extensions registered one.
      if (extensions && !notifiedMultiStoreRegistries.has(extensions.registry)) {
        const userStores = extensions.registry.noteStores.filter(isUserNoteStore);
        const winningUserStore = userStores.at(-1);
        if (winningUserStore && userStores.length >= 2) {
          notifiedMultiStoreRegistries.add(extensions.registry);
          emitNotice(
            `Using note store ${noteStoreLabel(winningUserStore)}; ignoring ${userStores
              .slice(0, -1)
              .map(noteStoreLabel)
              .join(", ")}.`,
            "info",
            extensions,
          );
        }
      }

      const active = extensions && selectActiveNoteStore(extensions.registry.noteStores, saveNotes);

      // Retire saved reviews whose subject is gone, once per session, when Hunk's own store is used.
      if (
        extensions &&
        active &&
        isBuiltInNoteStore(active) &&
        !prunedRegistries.has(extensions.registry)
      ) {
        prunedRegistries.add(extensions.registry);
        const commitCheck = options.openCommitCheck?.(bootstrap.reloadContext);
        void removeGoneSavedReviews(builtInNoteStoreDirectory(resolveEnv()), {
          ...(commitCheck ? { isCommitGone: commitCheck.isCommitGone } : {}),
          ...(targetKey !== undefined ? { keepKey: targetKey } : {}),
        })
          .catch((error: unknown) => {
            emitNotice(
              `Hunk could not prune saved notes: ${error instanceof Error ? error.message : String(error)}`,
              "warning",
              extensions,
            );
          })
          .finally(() => commitCheck?.close());
      }

      // Soft reload of the same target on the same review store: keep the running sync and its
      // recorded line text / revision metadata intact.
      if (
        activeSession &&
        extensions &&
        targetKey !== undefined &&
        activeSession.extensions === extensions &&
        activeSession.reviewStore === reviewStore &&
        activeSession.saveNotes === saveNotes &&
        activeSession.targetKey === targetKey
      ) {
        return;
      }

      if (activeSession) {
        void teardownActive(false);
      }

      if (!extensions || !active || !target || targetKey === undefined) return;

      const storeLabel = noteStoreLabel(active);
      const builtInActive = isBuiltInNoteStore(active);
      const { readHeadRevision, createArchiveCommitResolver, readReviewCommits } = options;
      const reloadContext = bootstrap.reloadContext;

      const storeForSync: ExtensionNoteStore =
        builtInActive && readReviewCommits && target.repoRoot && isCommitOrComparisonTarget(target)
          ? {
              id: active.store.id,
              save: (saveTarget, records) => active.store.save(saveTarget, records),
              async load(loadTarget) {
                const direct = await active.store.load(loadTarget);
                try {
                  const repoEntries = await listArchivedNotesForRepo(
                    builtInNoteStoreDirectory(resolveEnv()),
                    loadTarget.repoRoot!,
                  );
                  if (repoEntries.length === 0) return direct;
                  const covered = await readReviewCommits(loadTarget, reloadContext);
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
                  emitNotice(
                    `Hunk could not load archived notes: ${error instanceof Error ? error.message : String(error)}`,
                    "warning",
                    extensions,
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
        notify: (message, type) => emitNotice(message, type, extensions),
        ...(builtInActive && readHeadRevision
          ? { readRevision: () => readHeadRevision(reloadContext) }
          : {}),
      });

      const detachArchiver = builtInActive
        ? attachBuiltInNoteArchiver(active.store, {
            async prepareArchive(noteIds) {
              await sync.loaded;
              await sync.flush();
              const resolveCommit = createArchiveCommitResolver?.(reloadContext);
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
              await appendArchivedNotes(builtInNoteStoreDirectory(resolveEnv()), entries);
            },
          })
        : undefined;

      const flushes = extensions.registry.noteStoreFlushes;
      const flush = () => sync.flush();
      flushes.add(flush);

      activeSession = {
        extensions,
        reviewStore,
        saveNotes,
        targetKey,
        sync,
        detachArchiver,
        flush,
      };
    },
    async stop() {
      await teardownActive(true);
    },
  };
}
