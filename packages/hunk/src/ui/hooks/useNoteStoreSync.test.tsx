import { describe, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, useState } from "react";
import { createTestReviewDocument } from "../../../../../test/helpers/review-store-helpers";
import type { AppBootstrap } from "../../core/bootstrap";
import type { CliInput } from "../../core/run/commandInputs";
import { createReviewStore } from "../../core/review/store";
import type { ExtensionNoteStore, ExtensionReviewNoteStoreTarget } from "../../extension-api/types";
import { createExtensionNotificationHub } from "../../extensions/notifications";
import { createEmptyExtensionLoadResult } from "../../extensions/types";
import {
  appendArchivedNotes,
  builtInNoteStoreDirectory,
  createFileNoteStore,
  getBuiltInNoteArchiver,
  listArchivedNotes,
  savedReviewNotesPath,
} from "../../extensions/default/core/notes";
import { useNoteStoreSync } from "./useNoteStoreSync";

// Expected values come from the plan's note-store contract (task note "Embed Hunk as a panel
// inside Pi", step 5): one store is active, the last registered, replacing earlier ones; each
// review target is synced separately; pending saves are held for shutdown.

/** A store that records which targets it was asked to load. */
function createTestRecordingStore(id: string) {
  const loads: ExtensionReviewNoteStoreTarget[] = [];
  const store: ExtensionNoteStore = {
    id,
    load: async (target) => {
      loads.push(target);
      return [];
    },
    save: async () => {},
  };
  return { store, loads };
}

/** Launch facts for a working-tree review, staged or not, with saving on or off. */
function createTestLaunch(
  staged: boolean,
  saveNotes = false,
): Pick<AppBootstrap, "input" | "reloadContext"> {
  return {
    input: { kind: "vcs", staged, options: { saveNotes } } as CliInput,
    reloadContext: { cwd: "/repo", repoRoot: "/repo" },
  };
}

/** Mount the hook over one review, letting the test change the launch facts. */
async function renderTestSync(
  extensions: ReturnType<typeof createEmptyExtensionLoadResult>,
  initial: { staged: boolean; saveNotes: boolean },
  openCommitCheck?: Parameters<typeof useNoteStoreSync>[0]["openCommitCheck"],
  extra: Pick<
    Parameters<typeof useNoteStoreSync>[0],
    "readHeadRevision" | "createArchiveCommitResolver"
  > = {},
) {
  const reviewStore = createReviewStore(createTestReviewDocument(["alpha"]));
  let setLaunch!: (launch: { staged: boolean; saveNotes: boolean }) => void;

  function Harness() {
    const [launch, update] = useState(initial);
    setLaunch = update;
    useNoteStoreSync({
      bootstrap: createTestLaunch(launch.staged, launch.saveNotes),
      extensions,
      reviewStore,
      ...(openCommitCheck ? { openCommitCheck } : {}),
      ...extra,
    });
    return <text>sync</text>;
  }

  const setup = await testRender(<Harness />, { width: 10, height: 1 });
  const settle = async () =>
    act(async () => {
      await setup.renderOnce();
      await Bun.sleep(0);
    });
  await settle();
  return {
    setup,
    reviewStore,
    update: async (launch: { staged: boolean; saveNotes: boolean }) => {
      await act(async () => setLaunch(launch));
      await settle();
    },
  };
}

describe("useNoteStoreSync", () => {
  // Passes when only the last user-registered store loads, Hunk's own store is ignored, the
  // user is told which of several stores is used, a change of review target loads the new
  // target, and unmount leaves no flush registered once saves settle.
  test("syncs each review target with the last user-registered store", async () => {
    const notifications = createExtensionNotificationHub();
    const notices: string[] = [];
    notifications.subscribe((notification) => notices.push(notification.message));
    const extensions = createEmptyExtensionLoadResult("/repo", notifications);
    const builtIn = createTestRecordingStore("built-in");
    const first = createTestRecordingStore("first-store");
    const user = createTestRecordingStore("user-store");
    extensions.registry.noteStores.push(
      { extensionId: "hunk", origin: "bundled", store: builtIn.store },
      { extensionId: "mine", origin: "global", store: first.store },
      { extensionId: "theirs", origin: "global", store: user.store },
    );

    const { setup, update } = await renderTestSync(extensions, { staged: false, saveNotes: true });
    try {
      await update({ staged: true, saveNotes: true });

      expect(builtIn.loads).toEqual([]);
      expect(first.loads).toEqual([]);
      expect(user.loads.map((target) => target.spec[0])).toEqual(["unstaged", "staged"]);
      expect(new Set(user.loads.map((target) => target.key)).size).toBe(2);
      expect(notices).toEqual([
        "Using note store user-store (extension theirs); ignoring first-store (extension mine).",
      ]);
      expect(extensions.registry.noteStoreFlushes.size).toBe(1);
    } finally {
      await act(async () => setup.renderer.destroy());
    }
    await Bun.sleep(0);
    expect(extensions.registry.noteStoreFlushes.size).toBe(0);
  });

  // Source: Antonio's decision — saving is off by default and the built-in store is used only
  // when the user turns it on. Passes when Hunk's own store is not consulted until saving is on.
  test("uses Hunk's own store only when saving is turned on", async () => {
    const extensions = createEmptyExtensionLoadResult("/repo");
    const builtIn = createTestRecordingStore("built-in");
    extensions.registry.noteStores.push({
      extensionId: "hunk",
      origin: "bundled",
      store: builtIn.store,
    });

    const { setup, update } = await renderTestSync(extensions, { staged: false, saveNotes: false });
    try {
      expect(builtIn.loads).toEqual([]);
      expect(extensions.registry.noteStoreFlushes.size).toBe(0);
      await update({ staged: false, saveNotes: true });
      expect(builtIn.loads).toHaveLength(1);
    } finally {
      await act(async () => setup.renderer.destroy());
    }
  });

  // Source: Antonio's step-8 rule — with saving on, opening a review retires saved reviews whose
  // subject is gone, and nothing is pruned when saving is off or another store is in use. Passes
  // when a saved review of a deleted patch file is removed only in the built-in, saving-on case.
  test("prunes reviews whose subject is gone when Hunk's own store is used", async () => {
    const stateHome = mkdtempSync(join(tmpdir(), "hunk-prune-hook-"));
    const previousStateHome = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = stateHome;
    const directory = builtInNoteStoreDirectory(process.env);
    const builtIn = createFileNoteStore(directory);
    const goneTarget = {
      key: "c0ffee",
      operation: "patch" as const,
      spec: [join(stateHome, "deleted.patch")],
    };
    const seedGoneReview = () =>
      builtIn.save(goneTarget, [
        {
          note: {
            id: "user:1",
            source: "user",
            fileKey: "f",
            anchor: { intersectingHunkIndices: [0] },
            summary: "x",
            editable: true,
          },
          filePath: "a.ts",
          contentIdentity: "c",
        },
      ]);
    const goneFile = savedReviewNotesPath(directory, goneTarget);
    const builtInEntry = { extensionId: "hunk", origin: "bundled" as const, store: builtIn };

    try {
      // Saving off: nothing is pruned.
      await seedGoneReview();
      const off = createEmptyExtensionLoadResult("/repo");
      off.registry.noteStores.push(builtInEntry);
      const offRun = await renderTestSync(off, { staged: false, saveNotes: false });
      await Bun.sleep(50);
      expect(existsSync(goneFile)).toBe(true);
      await act(async () => offRun.setup.renderer.destroy());

      // A user store is in use: Hunk's own files are left alone.
      const user = createEmptyExtensionLoadResult("/repo");
      user.registry.noteStores.push(builtInEntry, {
        extensionId: "mine",
        origin: "global",
        store: createTestRecordingStore("user-store").store,
      });
      const userRun = await renderTestSync(user, { staged: false, saveNotes: true });
      await Bun.sleep(50);
      expect(existsSync(goneFile)).toBe(true);
      await act(async () => userRun.setup.renderer.destroy());

      // Saving on with the built-in store: the gone review is removed.
      const on = createEmptyExtensionLoadResult("/repo");
      on.registry.noteStores.push(builtInEntry);
      const onRun = await renderTestSync(on, { staged: false, saveNotes: true });
      const deadline = Date.now() + 2_000;
      while (existsSync(goneFile) && Date.now() < deadline) await Bun.sleep(10);
      expect(existsSync(goneFile)).toBe(false);
      await act(async () => onRun.setup.renderer.destroy());
    } finally {
      if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = previousStateHome;
      rmSync(stateHome, { recursive: true, force: true });
    }
  });

  // Source: Antonio's pruning rule with the 2026-11-24 decision that commit questions go to the
  // repository's VCS provider through the app tier. Passes when the session opens the commit
  // check for its own reload context, removes the saved commit review the check calls gone,
  // and closes the check once pruning ends.
  test("asks the session's commit check about saved commit reviews", async () => {
    const stateHome = mkdtempSync(join(tmpdir(), "hunk-prune-commit-hook-"));
    const previousStateHome = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = stateHome;
    const directory = builtInNoteStoreDirectory(process.env);
    const builtIn = createFileNoteStore(directory);
    const commitTarget: ExtensionReviewNoteStoreTarget = {
      key: "c0mm17",
      operation: "show",
      spec: ["abc123"],
      repoRoot: stateHome,
      review: { kind: "commit", provider: "Test", title: "gone", revision: "abc123" },
    };
    await builtIn.save(commitTarget, [
      {
        note: {
          id: "user:1",
          source: "user",
          fileKey: "f",
          anchor: { intersectingHunkIndices: [0] },
          summary: "x",
          editable: true,
        },
        filePath: "a.ts",
        contentIdentity: "c",
      },
    ]);
    const commitFile = savedReviewNotesPath(directory, commitTarget);
    const opened: string[] = [];
    const asked: string[] = [];
    let closed = false;
    const extensions = createEmptyExtensionLoadResult("/repo");
    extensions.registry.noteStores.push({ extensionId: "hunk", origin: "bundled", store: builtIn });

    try {
      const run = await renderTestSync(
        extensions,
        { staged: false, saveNotes: true },
        (context) => {
          opened.push(context.repoRoot ?? "");
          return {
            isCommitGone: async (_repoRoot, revision) => {
              asked.push(revision);
              return true;
            },
            close: async () => {
              closed = true;
            },
          };
        },
      );
      const deadline = Date.now() + 2_000;
      while ((existsSync(commitFile) || !closed) && Date.now() < deadline) await Bun.sleep(10);
      expect(existsSync(commitFile)).toBe(false);
      expect(opened).toEqual(["/repo"]);
      expect(asked).toEqual(["abc123"]);
      expect(closed).toBe(true);
      await act(async () => run.setup.renderer.destroy());
    } finally {
      if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = previousStateHome;
      rmSync(stateHome, { recursive: true, force: true });
    }
  });

  // Source: archive decisions D1 and D1b (task note, 2026-11-30) — the host attaches the built-in
  // archiver only while saving is on with Hunk's built-in store, detaches it on unmount, passes
  // head revision reading into sync, and writes prepared entries to the archive file.
  test("attaches the built-in archiver only when saving with Hunk's store and writes archived entries", async () => {
    const stateHome = mkdtempSync(join(tmpdir(), "hunk-archive-hook-"));
    const previousStateHome = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = stateHome;
    const directory = builtInNoteStoreDirectory(process.env);
    const builtIn = createFileNoteStore(directory);
    const builtInEntry = { extensionId: "hunk", origin: "bundled" as const, store: builtIn };

    try {
      // Saving off: no archiver attached.
      const off = createEmptyExtensionLoadResult("/repo");
      off.registry.noteStores.push(builtInEntry);
      const offRun = await renderTestSync(off, { staged: false, saveNotes: false });
      expect(getBuiltInNoteArchiver(builtIn)).toBeUndefined();
      await act(async () => offRun.setup.renderer.destroy());

      // User store active: built-in store gets no archiver.
      const user = createEmptyExtensionLoadResult("/repo");
      user.registry.noteStores.push(builtInEntry, {
        extensionId: "mine",
        origin: "global",
        store: createTestRecordingStore("user-store").store,
      });
      const userRun = await renderTestSync(user, { staged: false, saveNotes: true });
      expect(getBuiltInNoteArchiver(builtIn)).toBeUndefined();
      await act(async () => userRun.setup.renderer.destroy());

      // Saving on with built-in store: archiver attached, records head revision, commits archive.
      const on = createEmptyExtensionLoadResult("/repo");
      on.registry.noteStores.push(builtInEntry);
      const onRun = await renderTestSync(on, { staged: false, saveNotes: true }, undefined, {
        readHeadRevision: async () => ({ revisionId: "head-1", logicalId: "change-1" }),
        createArchiveCommitResolver: () => async (_target, record) => ({
          revisionId: "commit-2",
          ...(record.recordedRevision?.logicalId
            ? { logicalId: record.recordedRevision.logicalId }
            : {}),
        }),
      });
      const archiver = getBuiltInNoteArchiver(builtIn);
      expect(archiver).toBeDefined();

      // Wait until initial store load settles before writing the note.
      await archiver!.prepareArchive([]);
      onRun.reviewStore.dispatch({
        type: "notes/add-user",
        note: {
          note: {
            id: "user:stale-1",
            source: "user",
            fileKey: "alpha",
            anchor: { intersectingHunkIndices: [0] },
            summary: "Remember why",
            editable: true,
          },
          resolution: "stale",
        },
      });
      const prepared = await archiver!.prepareArchive(["user:stale-1"]);
      expect(prepared).toHaveLength(1);
      expect(prepared[0]?.record.recordedRevision).toEqual({
        revisionId: "head-1",
        logicalId: "change-1",
      });
      expect(prepared[0]?.commit).toEqual({ revisionId: "commit-2", logicalId: "change-1" });
      await archiver!.commitArchive(prepared);

      const archived = await listArchivedNotes(directory);
      expect(archived.map((entry) => entry.record.note.id)).toEqual(["user:stale-1"]);
      expect(archived[0]?.commit).toEqual({ revisionId: "commit-2", logicalId: "change-1" });

      await act(async () => onRun.setup.renderer.destroy());
      expect(getBuiltInNoteArchiver(builtIn)).toBeUndefined();
    } finally {
      if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = previousStateHome;
      rmSync(stateHome, { recursive: true, force: true });
    }
  });

  // Source: archive design D3 (task note, 2026-11-30) — opening a commit or comparison review
  // with Hunk's built-in store merges archived notes whose commit is covered by the review,
  // skips VCS lookup when the archive has nothing for the repo, and lets direct saved notes
  // override archived notes with the same id.
  test("loads matching archived notes on commit reviews and skips VCS lookup when archive is empty", async () => {
    const stateHome = mkdtempSync(join(tmpdir(), "hunk-archive-load-"));
    const previousStateHome = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = stateHome;
    const directory = builtInNoteStoreDirectory(process.env);
    const builtIn = createFileNoteStore(directory);
    const builtInEntry = { extensionId: "hunk", origin: "bundled" as const, store: builtIn };
    const repo = mkdtempSync(join(tmpdir(), "hunk-archive-load-repo-"));
    const showBootstrap: Pick<AppBootstrap, "input" | "reloadContext" | "review"> = {
      input: { kind: "show", ref: "sha-1", options: { saveNotes: true } } as CliInput,
      reloadContext: { cwd: repo, repoRoot: repo },
      review: { kind: "commit", provider: "Git", title: "sha-1", revision: "sha-1" },
    };

    try {
      // 1. Empty archive: readReviewCommits is never called.
      let commitCalls = 0;
      const emptyExt = createEmptyExtensionLoadResult(repo);
      emptyExt.registry.noteStores.push(builtInEntry);
      const emptyStore = createReviewStore(createTestReviewDocument(["alpha"]));
      function EmptyHarness() {
        useNoteStoreSync({
          bootstrap: showBootstrap,
          extensions: emptyExt,
          reviewStore: emptyStore,
          readReviewCommits: async () => {
            commitCalls += 1;
            return [{ revisionId: "sha-1" }];
          },
        });
        return <text>sync</text>;
      }
      const emptyRender = await testRender(<EmptyHarness />, { width: 10, height: 1 });
      await act(async () => {
        await emptyRender.renderOnce();
        await getBuiltInNoteArchiver(builtIn)!.prepareArchive([]);
      });
      expect(commitCalls).toBe(0);
      await act(async () => emptyRender.renderer.destroy());

      // 2. Archive has one matching note and one note on another commit; direct saved note overrides
      // an archived note with the same id.
      await appendArchivedNotes(directory, [
        {
          record: {
            note: {
              id: "user:arch-1",
              source: "user",
              fileKey: "alpha",
              anchor: { intersectingHunkIndices: [0], newRange: [1, 1] },
              summary: "Archived explanation",
              editable: true,
            },
            filePath: "alpha.ts",
            contentIdentity: "content:alpha",
            anchorText: { new: ["a0"] },
          },
          archivedAt: "2026-11-30T10:00:00.000Z",
          sourceTarget: { key: "wt", operation: "vcs", spec: ["unstaged", ""], repoRoot: repo },
          commit: { revisionId: "sha-1" },
        },
        {
          record: {
            note: {
              id: "user:other-commit",
              source: "user",
              fileKey: "alpha",
              anchor: { intersectingHunkIndices: [0], newRange: [1, 1] },
              summary: "Different commit",
              editable: true,
            },
            filePath: "alpha.ts",
            contentIdentity: "content:alpha",
            anchorText: { new: ["a0"] },
          },
          archivedAt: "2026-11-30T10:00:00.000Z",
          sourceTarget: { key: "wt", operation: "vcs", spec: ["unstaged", ""], repoRoot: repo },
          commit: { revisionId: "sha-other" },
        },
      ]);

      const loadedExt = createEmptyExtensionLoadResult(repo);
      loadedExt.registry.noteStores.push(builtInEntry);
      const loadedStore = createReviewStore(createTestReviewDocument(["alpha"]));
      function LoadedHarness() {
        useNoteStoreSync({
          bootstrap: showBootstrap,
          extensions: loadedExt,
          reviewStore: loadedStore,
          readReviewCommits: async () => {
            commitCalls += 1;
            return [{ revisionId: "sha-1" }];
          },
        });
        return <text>sync</text>;
      }
      const loadedRender = await testRender(<LoadedHarness />, { width: 10, height: 1 });
      await act(async () => {
        await loadedRender.renderOnce();
        await getBuiltInNoteArchiver(builtIn)!.prepareArchive([]);
      });
      expect(commitCalls).toBe(1);
      expect(loadedStore.getSnapshot().userNotes.map(({ note }) => note.id)).toEqual([
        "user:arch-1",
      ]);
      expect(loadedStore.getSnapshot().userNotes[0]?.resolution).toBe("active");
      await act(async () => loadedRender.renderer.destroy());
    } finally {
      if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = previousStateHome;
      rmSync(stateHome, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
