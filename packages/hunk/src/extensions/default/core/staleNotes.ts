/**
 * Bundled "Archive stale notes" command: archives every stale note of the current review and
 * removes it from the live view.
 *
 * A note is stale when the lines it was written about changed since: a reload that changed its
 * file, or a restore from the note store that could not find its line text unchanged. Rather
 * than deleting those notes, this command moves them into the built-in store's archive with the
 * commit they belong to (resolved by the host through Hunk's VCS provider) and removes them from
 * the open review.
 *
 * The command is enabled only while saving notes with Hunk's built-in store is active (the host
 * attaches its archiver to the built-in store instance). A note that still has a non-stale reply
 * cannot be removed, so it is neither archived nor removed and is reported to the user. Archive
 * writes happen atomically before live removal, and a reload during async commit lookup aborts
 * before anything is written or removed.
 */
import type {
  ExtensionFactory,
  ExtensionNoteStore,
  ExtensionReviewNoteControls,
  ExtensionReviewSnapshotNote,
} from "../../../extension-api/types";
import { getBuiltInNoteArchiver } from "./notes";

/** Command id within the Hunk vendor namespace: `hunk.notes.archiveStale`. */
export const ARCHIVE_STALE_NOTES_COMMAND_ID = "notes.archiveStale";

/**
 * Order the review's stale notes for removal: deepest replies first, each before its parent.
 *
 * Removing a note that still has a reply is refused, so a thread is removed from its leaves up.
 * Notes at the same depth keep snapshot order.
 */
export function staleNoteRemovalOrder(notes: readonly ExtensionReviewSnapshotNote[]): string[] {
  const parentById = new Map(notes.map((note) => [note.id, note.parentId] as const));
  const depthOf = (id: string) => {
    let depth = 0;
    const seen = new Set<string>();
    for (let parent = parentById.get(id); parent && !seen.has(parent); ) {
      seen.add(parent);
      depth += 1;
      parent = parentById.get(parent);
    }
    return depth;
  };

  return notes
    .filter((note) => note.resolution === "stale")
    .map((note, index) => ({ id: note.id, depth: depthOf(note.id), index }))
    .sort((left, right) => right.depth - left.depth || left.index - right.index)
    .map(({ id }) => id);
}

/**
 * Split confirmed stale notes into those that can be removed cleanly (no remaining descendant
 * outside the confirmed stale set) and those blocked by an active or unconfirmed descendant.
 */
export function partitionArchivableStaleNotes(
  notes: readonly ExtensionReviewSnapshotNote[],
  confirmedIds: ReadonlySet<string>,
): { archivable: string[]; blocked: string[] } {
  const candidateOrder = staleNoteRemovalOrder(notes).filter((id) => confirmedIds.has(id));
  const candidateSet = new Set(candidateOrder);

  // Any note outside `candidateSet` blocks every ancestor on its parent chain.
  const parentById = new Map(notes.map((note) => [note.id, note.parentId] as const));
  const blockedSet = new Set<string>();
  for (const note of notes) {
    if (candidateSet.has(note.id)) continue;
    const seen = new Set<string>();
    for (let parent = note.parentId; parent && !seen.has(parent); parent = parentById.get(parent)) {
      seen.add(parent);
      if (candidateSet.has(parent)) blockedSet.add(parent);
    }
  }

  return {
    archivable: candidateOrder.filter((id) => !blockedSet.has(id)),
    blocked: candidateOrder.filter((id) => blockedSet.has(id)),
  };
}

/** What one archive run did: the notes archived and removed, and any stale notes kept behind. */
export interface StaleNoteArchiveResult {
  archived: string[];
  kept: Array<{ id: string; code: string }>;
}

/** Remove notes in the given order, recording each refusal instead of stopping at it. */
function removeNotesInOrder(
  notes: ExtensionReviewNoteControls,
  order: readonly string[],
): { removed: string[]; kept: Array<{ id: string; code: string }> } {
  const result: { removed: string[]; kept: Array<{ id: string; code: string }> } = {
    removed: [],
    kept: [],
  };
  for (const id of order) {
    const outcome = notes.remove(id);
    if (outcome.ok) {
      result.removed.push(id);
    } else {
      result.kept.push({ id, code: outcome.code });
    }
  }
  return result;
}

/** Name a count of stale notes, singular or plural. */
function notesLabel(count: number) {
  return `${count} stale ${count === 1 ? "note" : "notes"}`;
}

/** Say what an archive run did, in one notice. */
export function describeStaleNoteArchive({ archived, kept }: StaleNoteArchiveResult) {
  const archivedText = `Archived ${notesLabel(archived.length)}.`;
  if (kept.length === 0) return archivedText;
  const blocked = kept.filter(({ code }) => code === "note-has-replies").length;
  const reason =
    blocked === kept.length
      ? `${kept.length === 1 ? "it still has" : "they still have"} replies`
      : "the review refused them";
  return `${archivedText} Kept ${notesLabel(kept.length)}: ${reason}.`;
}

/** Format an unknown error for a warning notice. */
function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** Build the bundled extension that registers the "Archive stale notes" command. */
export function createArchiveStaleNotesExtension({
  store,
}: {
  store: ExtensionNoteStore;
}): ExtensionFactory {
  return (hunk) => {
    hunk.registerCommand(
      {
        id: ARCHIVE_STALE_NOTES_COMMAND_ID,
        title: "Archive stale notes",
        key: "A",
        isEnabled: () => getBuiltInNoteArchiver(store) !== undefined,
      },
      async (ctx) => {
        const archiver = getBuiltInNoteArchiver(store);
        if (!archiver) {
          ctx.notify(
            "Archiving stale notes requires saving notes with Hunk's built-in store.",
            "warning",
          );
          return;
        }

        const before = ctx.review.snapshot();
        if (!before) {
          ctx.notify("The review is reloading; try again once it opens.", "warning");
          return;
        }

        const planned = staleNoteRemovalOrder(before.notes);
        if (planned.length === 0) {
          ctx.notify("No stale notes in this review.");
          return;
        }

        const confirmed = await ctx.dialogs.confirm({
          title: `Archive ${notesLabel(planned.length)}?`,
          body: "Stale notes were written on lines that have changed since. Archiving moves the reviewer's and agents' stale notes into the archive and removes them from this review.",
          confirmLabel: "archive",
        });
        if (!confirmed) return;

        // The review may have changed while the dialog was open: archive only notes the user
        // confirmed that are still stale and have no active replies blocking removal.
        const afterConfirm = ctx.review.snapshot();
        if (!afterConfirm) {
          ctx.notify("The review reloaded; no notes were archived.", "warning");
          return;
        }
        const confirmedIds = new Set(planned);
        const { archivable, blocked } = partitionArchivableStaleNotes(
          afterConfirm.notes,
          confirmedIds,
        );
        if (archivable.length === 0) {
          const kept = blocked.map((id) => ({ id, code: "note-has-replies" }));
          ctx.notify(describeStaleNoteArchive({ archived: [], kept }), "warning");
          return;
        }

        let prepared;
        try {
          prepared = await archiver.prepareArchive(archivable);
        } catch (error) {
          ctx.notify(`Could not prepare note archive: ${errorMessage(error)}`, "warning");
          return;
        }

        // Re-check after async VCS commit resolution before writing anything to disk.
        const afterPrepare = ctx.review.snapshot();
        if (!afterPrepare || afterPrepare.generation !== afterConfirm.generation) {
          ctx.notify("The review reloaded; no notes were archived.", "warning");
          return;
        }
        const { archivable: stillArchivable, blocked: newlyBlocked } =
          partitionArchivableStaleNotes(afterPrepare.notes, new Set(archivable));
        const stillArchivableSet = new Set(stillArchivable);
        const entriesToCommit = prepared.filter((entry) =>
          stillArchivableSet.has(entry.record.note.id),
        );
        const committedIds = new Set(entriesToCommit.map((entry) => entry.record.note.id));
        const idsToRemove = stillArchivable.filter((id) => committedIds.has(id));

        if (entriesToCommit.length > 0) {
          try {
            await archiver.commitArchive(entriesToCommit);
          } catch (error) {
            ctx.notify(`Could not write note archive: ${errorMessage(error)}`, "warning");
            return;
          }
        }

        const removal = removeNotesInOrder(ctx.review.notes, idsToRemove);
        const kept = [
          ...blocked.map((id) => ({ id, code: "note-has-replies" })),
          ...newlyBlocked.map((id) => ({ id, code: "note-has-replies" })),
          ...removal.kept,
        ];
        ctx.notify(
          describeStaleNoteArchive({ archived: removal.removed, kept }),
          kept.length > 0 ? "warning" : "info",
        );
      },
    );
  };
}
