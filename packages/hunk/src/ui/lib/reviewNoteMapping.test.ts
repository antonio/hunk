import { describe, expect, test } from "bun:test";
import { reviewLineAnchor } from "../../core/review/anchors";
import type { ReviewHunkSpan } from "../../core/review/geometry";
import type { ReviewNote } from "../../core/review/types";
import {
  createTestDiffFile,
  createTestSourceFetcher,
} from "../../../../../test/helpers/diff-helpers";
import { createTestStoredNote } from "../../../../../test/helpers/review-store-helpers";
import {
  groupStoredNotesByFileId,
  groupThreadedStoredNotesByFileId,
  storedDraftToDraftNote,
  storedNoteToLiveComment,
  storedNoteToUserNote,
  storedReviewNoteMetadata,
} from "./reviewNoteMapping";

/** Hunk spans placing new line 4 — the test agent note's line — in hunk 2. */
const testHunks: ReviewHunkSpan[] = [
  { additionStart: 1, additionCount: 1, deletionStart: 1, deletionCount: 1 },
  { additionStart: 2, additionCount: 1, deletionStart: 2, deletionCount: 1 },
  { additionStart: 4, additionCount: 1, deletionStart: 4, deletionCount: 1 },
];

/** Build one diff file with a real parsed hunk and an optional source fetcher. */
function testFile(id: string, fetcher?: ReturnType<typeof createTestSourceFetcher>) {
  return createTestDiffFile({
    after: "const alpha = 2;\n",
    before: "const alpha = 1;\n",
    id,
    path: `${id}.ts`,
    ...(fetcher ? { sourceFetcher: fetcher } : {}),
  });
}

describe("agent note projection", () => {
  // Source: the fields an agent comment carries (`hunk session comment add`). Passes when a
  // stored agent note renders as the live comment the review stream draws, with every body
  // field, its author, and its line in hunk 2.
  test("renders every field the review stream draws", () => {
    const note: ReviewNote = {
      id: "mcp:1",
      source: "agent",
      originalSource: "mcp",
      fileKey: "alpha",
      anchor: reviewLineAnchor(testHunks, { hunkIndex: 2, side: "new", line: 4 }),
      summary: "summary",
      rationale: "rationale",
      markup: "<p>markup</p>",
      author: "agent",
      createdAt: "2024-01-01T00:00:00.000Z",
      editable: false,
      tags: ["mcp"],
      confidence: "high",
    };

    expect(storedNoteToLiveComment(note, "alpha.ts")).toEqual({
      id: "mcp:1",
      reviewNoteId: "mcp:1",
      semanticallyStored: true,
      threadDepth: 0,
      source: "mcp",
      author: "agent",
      createdAt: "2024-01-01T00:00:00.000Z",
      updatedAt: undefined,
      filePath: "alpha.ts",
      hunkIndex: 2,
      side: "new",
      line: 4,
      oldRange: undefined,
      newRange: [4, 4],
      summary: "summary",
      rationale: "rationale",
      markup: "<p>markup</p>",
      title: undefined,
      tags: ["mcp"],
      confidence: "high",
    });
  });
});

describe("user note projection", () => {
  test("renders a stored user note as an editable annotation", () => {
    const note: ReviewNote = {
      id: "user:1",
      source: "user",
      fileKey: "alpha",
      anchor: reviewLineAnchor(
        [
          { additionStart: 1, additionCount: 1, deletionStart: 1, deletionCount: 1 },
          { additionStart: 9, additionCount: 1, deletionStart: 9, deletionCount: 1 },
        ],
        { hunkIndex: 1, side: "old", line: 9 },
      ),
      summary: "needs a test",
      createdAt: "2024-01-01T00:00:00.000Z",
      editable: true,
    };

    expect(storedNoteToUserNote(note, "alpha.ts")).toEqual({
      id: "user:1",
      reviewNoteId: "user:1",
      semanticallyStored: true,
      threadDepth: 0,
      source: "user",
      filePath: "alpha.ts",
      hunkIndex: 1,
      side: "old",
      line: 9,
      author: "user",
      createdAt: "2024-01-01T00:00:00.000Z",
      updatedAt: undefined,
      editable: true,
      oldRange: [9, 9],
      newRange: undefined,
      summary: "needs a test",
      rationale: undefined,
      markup: undefined,
      title: undefined,
      tags: undefined,
      confidence: undefined,
    });
  });
});

describe("draft projection", () => {
  test("derives the anchor range from the drafted line", () => {
    expect(
      storedDraftToDraftNote(
        { id: "draft:1", fileKey: "alpha", hunkIndex: 0, side: "new", line: 3, body: "wip" },
        testFile("alpha"),
      ),
    ).toEqual({
      id: "draft:1",
      kind: "create",
      fileId: "alpha",
      filePath: "alpha.ts",
      hunkIndex: 0,
      side: "new",
      line: 3,
      oldRange: undefined,
      newRange: [3, 3],
      body: "wip",
    });
  });
});

describe("groupStoredNotesByFileId", () => {
  const fileByKey = new Map([["alpha", testFile("alpha")]]);

  test("keeps stored order within one file", () => {
    const notes = ["mcp:1", "mcp:2"].map((id) => createTestStoredNote({ id, fileKey: "alpha" }));

    expect(
      groupStoredNotesByFileId(notes, fileByKey, storedNoteToLiveComment).alpha?.map(
        (note) => note.id,
      ),
    ).toEqual(["mcp:1", "mcp:2"]);
  });

  test("drops notes whose file left the review, and orphaned anchors", () => {
    const missingFile = createTestStoredNote({ id: "mcp:1", fileKey: "gone" });
    const orphaned = createTestStoredNote({
      id: "mcp:2",
      fileKey: "alpha",
      resolution: "orphaned",
    });

    expect(
      groupStoredNotesByFileId([missingFile, orphaned], fileByKey, storedNoteToLiveComment),
    ).toEqual({});
  });

  // Source: Antonio's terminal UX feedback (2026-12-04) — stale notes must carry their stale
  // status into terminal note metadata so the terminal card shows a visible stale marker.
  // Passes when stale entries surface `stale: true` and active entries omit it.
  test("carries stale status onto threaded terminal note projections", () => {
    const active = createTestStoredNote({ id: "user:active", fileKey: "alpha", source: "user" });
    const stale = createTestStoredNote({
      id: "user:stale",
      fileKey: "alpha",
      source: "user",
      resolution: "stale",
    });

    const grouped = groupThreadedStoredNotesByFileId(
      [
        { entry: active, depth: 0, rootId: active.note.id },
        { entry: stale, depth: 0, rootId: stale.note.id },
      ],
      fileByKey,
      (note, filePath, depth, hasReplies, threadGuide, isStale) =>
        storedNoteToUserNote(note, filePath, depth, hasReplies, threadGuide, isStale),
    );

    expect(storedReviewNoteMetadata(grouped.alpha![0]!)?.stale).toBeUndefined();
    expect(storedReviewNoteMetadata(grouped.alpha![1]!)?.stale).toBe(true);
  });
});
