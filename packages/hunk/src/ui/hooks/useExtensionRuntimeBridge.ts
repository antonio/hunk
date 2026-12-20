/**
 * Keeps extension capabilities aligned with the App and review generation that committed them.
 *
 * Commands, lifecycle events, panes, dialogs, and workspace operations all mint controls through
 * this bridge. Runtime-level command controls survive content-only reloads, while review-bound
 * controls expire when the mounted bootstrap changes. Hard remounts and registry replacement
 * synchronously retire captured authority before AppHost publishes lifecycle events.
 *
 * App still composes commands and navigation behavior. This hook owns the committed refs, public
 * review projections, capability leases, and liveness checks those surfaces share.
 */

import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import type { AppBootstrap } from "../../core/bootstrap";
import type { DiffFile } from "../../core/changeset/model";
import type { ReviewState } from "../../core/review/state";
import type {
  ExtensionCanonicalResolvedLayout,
  ExtensionCommandControls,
  ExtensionReviewControls,
  ExtensionReviewNavigation,
  ExtensionReviewNoteControls,
  ExtensionReviewPresentationControls,
  ExtensionReviewPresentationScope,
  ExtensionReviewSelection,
  ExtensionReviewSnapshot,
  ExtensionReviewViewedControls,
} from "../../extension-api/types";
import { toReadOnlyFileViews } from "../../extensions/events";
import { HUNK_VENDOR_EXTENSION_ID } from "../../extensions/extensionIds";
import {
  createExtensionReviewNoteControls,
  type ExtensionNoteWriteReview,
} from "../../extensions/reviewNotes";
import { createExtensionReviewViewedControls } from "../../extensions/reviewViewed";
import { buildExtensionReviewSnapshot } from "../../extensions/reviewSnapshot";
import type { ExtensionLoadResult } from "../../extensions/types";
import type { RevealedLineResult } from "./useTerminalReview";
import type { AppCommand } from "../lib/appCommands";
import {
  createExtensionCapabilityLease,
  type ExtensionCapabilityLease,
} from "../lib/extensionCapabilityLease";
import { createExtensionCommandControls } from "../lib/extensionCommandControls";
import { createGuardedReviewNavigation } from "../lib/extensionNavigation";
import { buildExtensionReviewSelection } from "../lib/extensionSelection";
import type { LineCursor } from "../lib/lineCursors";

export interface ExtensionRuntimeNavigationBindings {
  onSelectFile: (fileId: string) => void;
  onSelectHunk: (fileId: string, hunkIndex: number) => void;
  onRevealLine: (fileId: string, side: "old" | "new", line: number) => RevealedLineResult;
}

export interface ExtensionRuntimeBridge {
  commandControls: ExtensionCommandControls;
  /** Mint controls owned by the current registry and review generation. */
  createReviewCapabilityLease: () => ExtensionCapabilityLease;
  /** Build live navigation whose targets are resolved after awaited extension work. */
  createNavigation: (extensionId: string) => ExtensionReviewNavigation;
  /** Mint a review snapshot reader owned by the current review generation. */
  createReviewControls: (extensionId: string) => ExtensionReviewControls;
  /** Mint note-write controls owned by the current review generation. */
  createNoteControls: () => ExtensionReviewNoteControls;
  /** Mint viewed-file write controls owned by the current review generation. */
  createViewedControls: (extensionId?: string) => ExtensionReviewViewedControls;
  /** Read an authoritative snapshot of the current review generation, or null if unavailable. */
  readReviewSnapshot: () => ExtensionReviewSnapshot | null;
  /** Mint transient presentation controls owned by one extension and generation. */
  createPresentationControls: (extensionId: string) => ExtensionReviewPresentationControls;
  /** Read public file views for the latest committed review. */
  getCommittedFileViews: () => ReturnType<typeof toReadOnlyFileViews>;
  /** Project public file views for the render currently in progress. */
  getRenderFileViews: () => ReturnType<typeof toReadOnlyFileViews>;
  /** Snapshot the latest committed semantic selection at command invocation. */
  getSelection: () => ExtensionReviewSelection;
  /** Project selection for the render currently in progress. */
  getRenderSelection: () => ExtensionReviewSelection;
  /** Read the latest committed internal selected file id. */
  getSelectedFileId: () => string | null;
  /** Commit App-owned commands and navigation after the matching render succeeds. */
  commitBindings: (
    commands: readonly AppCommand[],
    navigation: ExtensionRuntimeNavigationBindings,
  ) => void;
}

/** The review producer seam extensions read snapshots from and write notes through. */
interface ReviewSnapshotProducer extends ExtensionNoteWriteReview {
  getPositionedReviewState: () => { generation: string; state: ReviewState } | undefined;
}

interface SelectionInputs {
  files: readonly DiffFile[];
  getLayout: () => ExtensionCanonicalResolvedLayout;
  getSelection: () => { fileId: string | null; hunkIndex: number | null };
  getActiveLineCursor: () => Pick<LineCursor, "fileId" | "hunkIndex" | "target"> | null;
}

const unavailableNavigation: ExtensionRuntimeNavigationBindings = {
  onSelectFile: () => {},
  onSelectHunk: () => {},
  onRevealLine: () => "none",
};

/** Coordinate committed extension authority and public review projections. */
export function useExtensionRuntimeBridge({
  extensions,
  files,
  viewedFileIds,
  getActiveLineCursor,
  getSelection,
  getLayout,
  reviewGeneration,
  reviewProducer,
  onExtensionViewedChange,
  createPresentationControls = () => ({
    setPresentationScope: () => false,
    clearPresentationScope: () => undefined,
  }),
}: {
  extensions?: ExtensionLoadResult;
  files: readonly DiffFile[];
  viewedFileIds?: ReadonlySet<string>;
  getActiveLineCursor: SelectionInputs["getActiveLineCursor"];
  getSelection: SelectionInputs["getSelection"];
  getLayout: () => ExtensionCanonicalResolvedLayout;
  reviewGeneration: AppBootstrap;
  reviewProducer?: ReviewSnapshotProducer;
  onExtensionViewedChange?: (change: { fileKey: string; viewed: boolean }) => void;
  createPresentationControls?: (extensionId: string) => ExtensionReviewPresentationControls;
}): ExtensionRuntimeBridge {
  const appAliveRef = useRef(false);
  const activeRegistryRef = useRef(extensions?.registry);
  const activeReviewGenerationRef = useRef(reviewGeneration);
  const committedSelectionRef = useRef<SelectionInputs>({
    files,
    getLayout,
    getSelection,
    getActiveLineCursor,
  });
  const committedViewedFileIdsRef = useRef<ReadonlySet<string> | undefined>(viewedFileIds);
  const commandsRef = useRef<readonly AppCommand[]>([]);
  const navigationRef = useRef<ExtensionRuntimeNavigationBindings>(unavailableNavigation);
  const fileViewsCacheRef = useRef<{
    source: readonly DiffFile[];
    viewedFileIds?: ReadonlySet<string>;
    views: ReturnType<typeof toReadOnlyFileViews>;
  } | null>(null);

  // Cache public file objects until the underlying visible-file list or viewed marks change.
  const projectFileViews = useCallback(
    (source: readonly DiffFile[], viewed?: ReadonlySet<string>) => {
      const cache = fileViewsCacheRef.current;
      if (cache?.source === source && cache.viewedFileIds === viewed) return cache.views;

      const views = toReadOnlyFileViews(source, viewed);
      fileViewsCacheRef.current = { source, viewedFileIds: viewed, views };
      return views;
    },
    [],
  );

  // Commit liveness and review facts before AppHost publishes lifecycle events.
  useLayoutEffect(() => {
    // Child layout effects commit before AppHost publishes startup/reload lifecycle events.
    appAliveRef.current = true;
    activeRegistryRef.current = extensions?.registry;
    activeReviewGenerationRef.current = reviewGeneration;
    committedSelectionRef.current = { files, getLayout, getSelection, getActiveLineCursor };
    committedViewedFileIdsRef.current = viewedFileIds;

    return () => {
      // Layout cleanup closes the hard-remount window before the parent can publish a successor.
      appAliveRef.current = false;
    };
  }, [
    extensions?.registry,
    files,
    getActiveLineCursor,
    getLayout,
    getSelection,
    reviewGeneration,
    viewedFileIds,
  ]);

  const getCommittedFileViews = useCallback(
    () => projectFileViews(committedSelectionRef.current.files, committedViewedFileIdsRef.current),
    [projectFileViews],
  );
  const getRenderFileViews = useCallback(
    () => projectFileViews(files, viewedFileIds),
    [files, projectFileViews, viewedFileIds],
  );

  // Command controls survive content reloads but expire with the App or registry.
  const commandControls = useMemo(() => {
    const lease = createExtensionCapabilityLease({
      owningRegistry: extensions?.registry,
      getActiveRegistry: () => activeRegistryRef.current,
      isAppAlive: () => appAliveRef.current,
    });
    return createExtensionCommandControls({
      getCommands: () => commandsRef.current,
      isLive: lease.isLive,
    });
  }, [extensions?.registry]);

  // Review controls also expire when the mounted review generation changes.
  const createReviewCapabilityLease = useCallback(
    (extensionId?: string) => {
      if (extensionId === HUNK_VENDOR_EXTENSION_ID && extensions?.registry === undefined) {
        return Object.freeze({
          isLive: () =>
            appAliveRef.current && activeReviewGenerationRef.current === reviewGeneration,
        });
      }
      return createExtensionCapabilityLease({
        owningRegistry: extensions?.registry,
        getActiveRegistry: () => activeRegistryRef.current,
        isAppAlive: () => appAliveRef.current,
        isReviewCurrent: () => activeReviewGenerationRef.current === reviewGeneration,
      });
    },
    [extensions?.registry, reviewGeneration],
  );

  // Freeze public selection from the latest committed review when a command starts.
  const getPublicSelection = useCallback(() => {
    const current = committedSelectionRef.current;
    const { fileId, hunkIndex } = current.getSelection();
    return buildExtensionReviewSelection({
      files: projectFileViews(current.files, committedViewedFileIdsRef.current),
      layout: current.getLayout(),
      selectedFileId: fileId,
      selectedHunkIndex: hunkIndex,
      lineCursor: current.getActiveLineCursor(),
    });
  }, [projectFileViews]);

  const getRenderSelection = useCallback(() => {
    const { fileId, hunkIndex } = getSelection();
    return buildExtensionReviewSelection({
      files: projectFileViews(files, viewedFileIds),
      layout: getLayout(),
      selectedFileId: fileId,
      selectedHunkIndex: hunkIndex,
      lineCursor: getActiveLineCursor(),
    });
  }, [files, getActiveLineCursor, getLayout, getSelection, projectFileViews, viewedFileIds]);

  const getSelectedFileId = useCallback(
    () => committedSelectionRef.current.getSelection().fileId,
    [],
  );

  // Resolve navigation targets and callbacks at call time, including after awaits.
  const createNavigation = useCallback(
    (extensionId: string) => {
      const lease = createReviewCapabilityLease();
      return createGuardedReviewNavigation({
        extensionId,
        getFiles: () => committedSelectionRef.current.files,
        isLive: lease.isLive,
        notify: (message, type) => extensions?.context.notify(message, type),
        onSelectFile: (fileId) => navigationRef.current.onSelectFile(fileId),
        onSelectHunk: (fileId, hunkIndex) => navigationRef.current.onSelectHunk(fileId, hunkIndex),
        onRevealLine: (fileId, side, line) =>
          navigationRef.current.onRevealLine(fileId, side, line),
      });
    },
    [createReviewCapabilityLease, extensions],
  );

  // Write notes only while the captured review generation is still current.
  const createNoteControls = useCallback(() => {
    const lease = createReviewCapabilityLease();
    return createExtensionReviewNoteControls({
      isLive: lease.isLive,
      getReview: () => reviewProducer,
    });
  }, [createReviewCapabilityLease, reviewProducer]);

  // Write viewed marks only while the captured review generation is still current.
  // Bundled Hunk UI commands represent direct user interactions (`origin: "user"`), while
  // third-party extension writes are attributed to `"extension"` so sync loops stay silent.
  const createViewedControls = useCallback(
    (extensionId?: string) => {
      const lease = createReviewCapabilityLease(extensionId);
      const recordChange =
        extensionId === HUNK_VENDOR_EXTENSION_ID ? undefined : onExtensionViewedChange;
      return createExtensionReviewViewedControls({
        isLive: lease.isLive,
        getReview: () => reviewProducer,
        onExtensionChange: recordChange,
      });
    },
    [createReviewCapabilityLease, onExtensionViewedChange, reviewProducer],
  );

  const readReviewSnapshot = useCallback(() => {
    const positioned = reviewProducer?.getPositionedReviewState();
    if (!positioned) return null;
    return buildExtensionReviewSnapshot(positioned.generation, positioned.state);
  }, [reviewProducer]);

  // Read snapshots only while the captured review generation is still current.
  const createReviewControls = useCallback(
    (extensionId: string) => {
      const lease = createReviewCapabilityLease(extensionId);
      const presentation = createPresentationControls(extensionId);
      const viewed = createViewedControls(extensionId);
      return Object.freeze({
        notes: createNoteControls(),
        setFileViewed: viewed.setFileViewed,
        snapshot() {
          if (!lease.isLive()) return null;
          return readReviewSnapshot();
        },
        setPresentationScope(scope: ExtensionReviewPresentationScope) {
          return lease.isLive() && presentation.setPresentationScope(scope);
        },
        clearPresentationScope() {
          if (lease.isLive()) presentation.clearPresentationScope();
        },
      });
    },
    [
      createNoteControls,
      createPresentationControls,
      createReviewCapabilityLease,
      createViewedControls,
      readReviewSnapshot,
    ],
  );

  // Publish App-owned commands and navigation only after their render commits.
  const commitBindings = useCallback(
    (commands: readonly AppCommand[], navigation: ExtensionRuntimeNavigationBindings) => {
      commandsRef.current = commands;
      navigationRef.current = navigation;
    },
    [],
  );

  return {
    commandControls,
    createReviewCapabilityLease,
    createNavigation,
    createReviewControls,
    createNoteControls,
    createViewedControls,
    readReviewSnapshot,
    createPresentationControls,
    getCommittedFileViews,
    getRenderFileViews,
    getSelection: getPublicSelection,
    getRenderSelection,
    getSelectedFileId,
    commitBindings,
  };
}

/** Commit App-owned command and navigation bindings after their render succeeds. */
export function useExtensionRuntimeBindings({
  commands,
  navigation,
  runtime,
}: {
  commands: readonly AppCommand[];
  navigation: ExtensionRuntimeNavigationBindings;
  runtime: ExtensionRuntimeBridge;
}) {
  useLayoutEffect(() => {
    runtime.commitBindings(commands, navigation);
  }, [commands, navigation, runtime]);
}
