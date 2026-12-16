/**
 * Connects the mounted terminal review to the session's active note store.
 *
 * Delegates all store selection, startup pruning, built-in archive handoff, and commit-range
 * archived-note loading to `createNoteStoreSessionController` (`extensions/noteStoreSession.ts`),
 * shared with headless `--web` reviews. This hook owns only the React effect lifetime.
 */
import { useEffect, useRef } from "react";
import type { AppBootstrap, ReloadContext } from "../../core/bootstrap";
import type { ReviewNoteRevision } from "../../core/review/noteRecords";
import type { ReviewStore } from "../../core/review/store";
import type { CommitCheck } from "../../extensions/default/core/notes";
import {
  createNoteStoreSessionController,
  type ArchivedNoteCommitResolver,
  type NoteStoreSessionController,
  type ReviewCoveredRevisionsReader,
} from "../../extensions/noteStoreSession";
import { reviewNoteStoreTarget } from "../../extensions/noteStoreTarget";
import type { ExtensionLoadResult } from "../../extensions/types";

export type { ArchivedNoteCommitResolver, ReviewCoveredRevisionsReader };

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
  const callbacksRef = useRef({
    openCommitCheck,
    readHeadRevision,
    createArchiveCommitResolver,
    readReviewCommits,
  });
  callbacksRef.current = {
    openCommitCheck,
    readHeadRevision,
    createArchiveCommitResolver,
    readReviewCommits,
  };

  const controllerRef = useRef<NoteStoreSessionController | null>(null);
  controllerRef.current ??= createNoteStoreSessionController({
    openCommitCheck: (context) => callbacksRef.current.openCommitCheck?.(context),
    readHeadRevision: (context) =>
      callbacksRef.current.readHeadRevision?.(context) ?? Promise.resolve(undefined),
    createArchiveCommitResolver: (context) =>
      callbacksRef.current.createArchiveCommitResolver?.(context) ?? (async () => undefined),
    readReviewCommits: (target, context) =>
      callbacksRef.current.readReviewCommits?.(target, context) ?? Promise.resolve([]),
  });

  const targetKey = reviewNoteStoreTarget(bootstrap)?.key;
  const saveNotes = bootstrap.input.options.saveNotes === true;

  useEffect(() => {
    controllerRef.current?.sync({ bootstrap, extensions, reviewStore });
    // Target identity (`targetKey`) drives sync replacement; soft reloads keep the running sync.
  }, [extensions, reviewStore, saveNotes, targetKey]);

  useEffect(
    () => () => {
      void controllerRef.current?.stop();
    },
    [],
  );
}
