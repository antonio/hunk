import { describe, expect, test } from "bun:test";
import {
  createTestReviewDocument,
  createTestReviewFile,
} from "../../../../../../test/helpers/review-store-helpers";
import { applyReviewIntent } from "../../../core/review/intents";
import { createReviewStore } from "../../../core/review/store";
import type {
  ExtensionCommand,
  ExtensionCommandContext,
  ExtensionCommandHandler,
  ExtensionConfirmOptions,
  ExtensionNoteStore,
  ExtensionReviewNoteControls,
  ExtensionReviewSnapshot,
  ExtensionReviewSnapshotNote,
  HunkExtensionAPI,
} from "../../../extension-api/types";
import { createExtensionReviewNoteControls } from "../../reviewNotes";
import { buildExtensionReviewSnapshot } from "../../reviewSnapshot";
import {
  attachBuiltInNoteArchiver,
  type ArchivedReviewNote,
  type BuiltInNoteArchiver,
} from "./notes";
import {
  ARCHIVE_STALE_NOTES_COMMAND_ID,
  createArchiveStaleNotesExtension,
  describeStaleNoteArchive,
  partitionArchivableStaleNotes,
  staleNoteRemovalOrder,
} from "./staleNotes";

// Expected values come from Antonio's archive decisions (task note, 2026-11-24 and 2026-11-30):
// "Archive stale notes" is enabled only when saving with Hunk's built-in store, moves confirmed
// stale notes (reviewer and agent alike, replies before parents) into the archive before removing
// them from the review, skips active notes and stale notes blocked by active replies, and leaves
// notes untouched if the review reloads or the archive write fails.

/** A snapshot note with only the fields archive planning reads. */
function testSnapshotNote(
  id: string,
  resolution: ExtensionReviewSnapshotNote["resolution"],
  parentId?: string,
): ExtensionReviewSnapshotNote {
  return { id, resolution, ...(parentId ? { parentId } : {}) } as ExtensionReviewSnapshotNote;
}

/** A minimal built-in store stand-in used as the WeakMap key for archiver attachment. */
function createTestStoreKey(): ExtensionNoteStore {
  return {
    id: "built-in",
    load: async () => [],
    save: async () => {},
  };
}

/** Capture the registered command metadata and handler from the bundled extension. */
function registerTestArchiveCommand(store: ExtensionNoteStore) {
  let command: ExtensionCommand | undefined;
  let handler: ExtensionCommandHandler | undefined;
  const hunk = {
    registerCommand: (registeredCommand: ExtensionCommand, registered: ExtensionCommandHandler) => {
      expect(registeredCommand.id).toBe(ARCHIVE_STALE_NOTES_COMMAND_ID);
      command = registeredCommand;
      handler = registered;
    },
  } as unknown as HunkExtensionAPI;
  createArchiveStaleNotesExtension({ store })(hunk);
  return { command: command!, handler: handler! };
}

/** A review store behind real note controls and snapshots, as a command handler sees them. */
function createTestReview() {
  const store = createReviewStore(createTestReviewDocument(["alpha", "beta"]));
  let generation = "g1";
  let sequence = 0;
  const notes = createExtensionReviewNoteControls({
    isLive: () => true,
    getReview: () => ({
      getPositionedReviewState: () => ({ generation, state: store.getSnapshot() }),
      applyIntent: (intent, facts) => applyReviewIntent(store, intent, facts),
    }),
    newId: () => `${++sequence}`,
    now: () => "2026-11-30T00:00:00.000Z",
  });
  const snapshot = () => buildExtensionReviewSnapshot(generation, store.getSnapshot());
  const bumpGeneration = () => {
    generation = "g2";
  };
  return { store, notes, snapshot, bumpGeneration };
}

/** Run the command once against a review, answering its confirm dialog with `answer`. */
async function runTestCommand(
  handler: ExtensionCommandHandler,
  review: {
    notes: ExtensionReviewNoteControls;
    snapshot: () => ExtensionReviewSnapshot | null;
  },
  answer: boolean | ((options: ExtensionConfirmOptions) => Promise<boolean>),
) {
  const notices: Array<[string, string | undefined]> = [];
  const confirms: ExtensionConfirmOptions[] = [];
  const ctx = {
    review: { notes: review.notes, snapshot: review.snapshot },
    dialogs: {
      confirm: (options: ExtensionConfirmOptions) => {
        confirms.push(options);
        return typeof answer === "function" ? answer(options) : Promise.resolve(answer);
      },
    },
    notify: (message: string, type?: string) => notices.push([message, type]),
  } as unknown as ExtensionCommandContext;
  await handler(ctx);
  return { notices, confirms };
}

/** Build a fake archived entry for one note id. */
function fakeArchivedEntry(id: string): ArchivedReviewNote {
  return {
    record: {
      note: {
        id,
        source: "user",
        fileKey: "alpha",
        anchor: { intersectingHunkIndices: [0] },
        summary: `summary ${id}`,
        editable: true,
      },
      filePath: "alpha.ts",
      contentIdentity: "content:alpha",
    },
    archivedAt: "2026-11-30T10:00:00.000Z",
    sourceTarget: { key: "k1", operation: "vcs", spec: ["unstaged", ""], repoRoot: "/repo" },
  };
}

describe("staleNoteRemovalOrder", () => {
  // Passes when only stale notes are planned and every reply comes before the note it replies
  // to, however deep the thread, with same-depth notes in snapshot order.
  test("plans stale notes from the deepest reply up", () => {
    expect(
      staleNoteRemovalOrder([
        testSnapshotNote("root", "stale"),
        testSnapshotNote("active", "active"),
        testSnapshotNote("reply", "stale", "root"),
        testSnapshotNote("other", "stale"),
        testSnapshotNote("nested", "stale", "reply"),
        testSnapshotNote("orphan", "orphaned"),
      ]),
    ).toEqual(["nested", "reply", "root", "other"]);
  });
});

describe("partitionArchivableStaleNotes", () => {
  // Passes when a stale parent with an active reply is placed in blocked rather than archivable,
  // while an all-stale thread is fully archivable in leaf-first order.
  test("blocks stale notes that still have an active descendant", () => {
    const notes = [
      testSnapshotNote("stale-root", "stale"),
      testSnapshotNote("active-reply", "active", "stale-root"),
      testSnapshotNote("stale-parent", "stale"),
      testSnapshotNote("stale-child", "stale", "stale-parent"),
    ];
    expect(
      partitionArchivableStaleNotes(notes, new Set(["stale-root", "stale-parent", "stale-child"])),
    ).toEqual({
      archivable: ["stale-child", "stale-parent"],
      blocked: ["stale-root"],
    });
  });
});

describe("describeStaleNoteArchive", () => {
  // Passes when the notice counts archived notes and explains why any stale notes were kept.
  test("reports archived and kept notes", () => {
    expect(describeStaleNoteArchive({ archived: ["a"], kept: [] })).toBe("Archived 1 stale note.");
    expect(
      describeStaleNoteArchive({
        archived: ["a", "b"],
        kept: [{ id: "c", code: "note-has-replies" }],
      }),
    ).toBe("Archived 2 stale notes. Kept 1 stale note: it still has replies.");
  });
});

describe("Archive stale notes", () => {
  /** A review with an agent comment and its reviewer reply on alpha, and an agent note on beta. */
  function createTestNotedReview() {
    const review = createTestReview();
    const agent = review.notes.create({
      filePath: "alpha.ts",
      hunkIndex: 0,
      body: { summary: "Agent on alpha" },
      as: "agent",
    });
    const reply = review.notes.create({
      parentId: agent.ok ? agent.note.id : "",
      body: { summary: "Reviewer reply" },
      as: "user",
    });
    const kept = review.notes.create({
      filePath: "beta.ts",
      hunkIndex: 0,
      body: { summary: "Agent on beta" },
      as: "agent",
    });
    if (!agent.ok || !reply.ok || !kept.ok) throw new Error("test notes were refused");
    return { review, ids: { agent: agent.note.id, reply: reply.note.id, kept: kept.note.id } };
  }

  /** Reload the review with alpha's content changed, which marks alpha's notes stale. */
  function reloadWithAlphaChanged(store: ReturnType<typeof createTestReview>["store"]) {
    const alpha = createTestReviewFile({ key: "alpha", contentIdentity: "content:alpha:v2" });
    store.dispatch({
      type: "document/reconcile",
      document: { files: [alpha, createTestReviewFile({ key: "beta" })] },
    });
  }

  // Passes when isEnabled is false until a host archiver is attached, and returns to false on detach.
  test("is enabled only while a host archiver is attached to the built-in store", () => {
    const storeKey = createTestStoreKey();
    const { command } = registerTestArchiveCommand(storeKey);
    const archiver: BuiltInNoteArchiver = {
      prepareArchive: async () => [],
      commitArchive: async () => {},
    };

    expect(command.key).toBe("A");
    expect(command.isEnabled?.()).toBe(false);
    const detach = attachBuiltInNoteArchiver(storeKey, archiver);
    expect(command.isEnabled?.()).toBe(true);
    detach();
    expect(command.isEnabled?.()).toBe(false);
  });

  // Passes when confirming commits stale notes to the archive before removing them from the
  // review, leaves active notes untouched, and cancelling writes and removes nothing.
  test("archives confirmed stale notes before removing them and leaves active notes", async () => {
    const storeKey = createTestStoreKey();
    const { handler } = registerTestArchiveCommand(storeKey);
    const committed: string[][] = [];
    const detach = attachBuiltInNoteArchiver(storeKey, {
      prepareArchive: async (ids) => ids.map(fakeArchivedEntry),
      commitArchive: async (entries) => {
        committed.push(entries.map((entry) => entry.record.note.id));
      },
    });

    try {
      const { review, ids } = createTestNotedReview();
      reloadWithAlphaChanged(review.store);

      const cancelled = await runTestCommand(handler, review, false);
      expect(cancelled.confirms[0]?.title).toBe("Archive 2 stale notes?");
      expect(cancelled.confirms[0]?.confirmLabel).toBe("archive");
      expect(committed).toEqual([]);
      expect(review.snapshot()!.notes).toHaveLength(3);

      const archived = await runTestCommand(handler, review, true);
      expect(archived.notices).toEqual([["Archived 2 stale notes.", "info"]]);
      expect(committed).toEqual([[ids.reply, ids.agent]]);
      expect(review.snapshot()!.notes.map(({ id }) => id)).toEqual([ids.kept]);
    } finally {
      detach();
    }
  });

  // Passes when a stale note that gains an unconfirmed reply while the confirm dialog is open
  // is never archived or removed, and a warning reports that it was kept.
  test("keeps and does not archive a stale note blocked by an unconfirmed reply", async () => {
    const storeKey = createTestStoreKey();
    const { handler } = registerTestArchiveCommand(storeKey);
    const committed: string[][] = [];
    const detach = attachBuiltInNoteArchiver(storeKey, {
      prepareArchive: async (ids) => ids.map(fakeArchivedEntry),
      commitArchive: async (entries) => {
        committed.push(entries.map((entry) => entry.record.note.id));
      },
    });

    try {
      const review = createTestReview();
      const root = review.notes.create({
        filePath: "alpha.ts",
        hunkIndex: 0,
        body: { summary: "Stale root" },
        as: "agent",
      });
      if (!root.ok) throw new Error("root refused");
      reloadWithAlphaChanged(review.store);

      let lateReplyId = "";
      const result = await runTestCommand(handler, review, async () => {
        const freshReply = review.notes.create({
          parentId: root.note.id,
          body: { summary: "Reply added while dialog was open" },
          as: "user",
        });
        if (!freshReply.ok) throw new Error("reply refused");
        lateReplyId = freshReply.note.id;
        return true;
      });
      expect(committed).toEqual([]);
      expect(review.snapshot()!.notes.map(({ id }) => id)).toEqual([root.note.id, lateReplyId]);
      expect(result.notices).toEqual([
        ["Archived 0 stale notes. Kept 1 stale note: it still has replies.", "warning"],
      ]);
    } finally {
      detach();
    }
  });

  // Passes when an archive write error leaves every note untouched in the review and reports a
  // warning, and a review reload during async commit lookup aborts before writing or removing.
  test("leaves live notes untouched when commitArchive fails or the review reloads mid-lookup", async () => {
    const storeKey = createTestStoreKey();
    const { handler } = registerTestArchiveCommand(storeKey);
    const { review, ids } = createTestNotedReview();
    reloadWithAlphaChanged(review.store);

    // 1. Archive write failure leaves live notes intact.
    let detach = attachBuiltInNoteArchiver(storeKey, {
      prepareArchive: async (noteIds) => noteIds.map(fakeArchivedEntry),
      commitArchive: async () => {
        throw new Error("disk full");
      },
    });
    try {
      const failed = await runTestCommand(handler, review, true);
      expect(failed.notices[0]?.[1]).toBe("warning");
      expect(failed.notices[0]?.[0]).toContain("disk full");
      expect(review.snapshot()!.notes).toHaveLength(3);
    } finally {
      detach();
    }

    // 2. Reload during async prepareArchive aborts before commitArchive or removal.
    let commitCalled = false;
    detach = attachBuiltInNoteArchiver(storeKey, {
      prepareArchive: async (noteIds) => {
        review.bumpGeneration();
        return noteIds.map(fakeArchivedEntry);
      },
      commitArchive: async () => {
        commitCalled = true;
      },
    });
    try {
      const reloaded = await runTestCommand(handler, review, true);
      expect(commitCalled).toBe(false);
      expect(reloaded.notices).toEqual([
        ["The review reloaded; no notes were archived.", "warning"],
      ]);
      expect(
        review
          .snapshot()!
          .notes.map(({ id }) => id)
          .sort(),
      ).toEqual([ids.agent, ids.reply, ids.kept].sort());
    } finally {
      detach();
    }
  });
});
