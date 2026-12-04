/**
 * Hunk's built-in note store: one JSON file per review under the user's state directory.
 *
 * Registered by a bundled extension, so it is active only when no user extension registers a
 * store of its own, and the host uses it only when the user turned saving on (`save_notes` or
 * `--save-notes`). Every review's notes live in one place — `$XDG_STATE_HOME/hunk/notes`, or
 * `~/.local/state/hunk/notes` — never in a repository's git directory, so a review never writes
 * into a checkout other people share, and the cleanup commands reach every saved review.
 *
 * Each file is replaced whole: written to a temporary file in the same directory, then renamed
 * over the old one, so a crash or a failed write leaves the previous complete set. A file holds
 * only the target and the records, nothing time-dependent, so saving the same set twice writes
 * the same bytes; the file's modification time says when its notes last changed. Files are
 * readable by the user only.
 */
import { randomUUID } from "node:crypto";
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { resolveCanonicalPath } from "../../../core/run/paths";
import type {
  ExtensionFactory,
  ExtensionNoteStore,
  ExtensionReviewNoteRevision,
  ExtensionReviewNoteStoreTarget,
  ExtensionStoredReviewNoteRecord,
} from "../../../extension-api/types";

/** Id of the built-in store, as messages name it. */
export const BUILT_IN_NOTE_STORE_ID = "built-in";

/** Format version of one saved review file. */
const NOTE_FILE_VERSION = 1;

/** One saved review file's contents. */
export interface SavedReviewNotesFile {
  version: typeof NOTE_FILE_VERSION;
  target: ExtensionReviewNoteStoreTarget;
  records: readonly ExtensionStoredReviewNoteRecord[];
}

/** Where the built-in store keeps saved reviews for one environment. */
export function builtInNoteStoreDirectory(
  env: Record<string, string | undefined>,
  home = homedir(),
) {
  const stateHome = env.XDG_STATE_HOME?.trim() || join(home, ".local", "state");
  return join(stateHome, "hunk", "notes");
}

/** The file one review's notes are saved in. Target keys are hex digests, safe as names. */
export function savedReviewNotesPath(directory: string, target: { key: string }) {
  return join(directory, `${target.key}.json`);
}

/** Whether an error says the file does not exist. */
function isMissing(error: unknown) {
  return (error as { code?: unknown } | null)?.code === "ENOENT";
}

/** Write one private JSON file atomically through a temporary sibling file and rename. */
async function writePrivateJsonFile(path: string, data: unknown) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Create the file-backed store that keeps saved reviews in `directory`. */
export function createFileNoteStore(directory: string): ExtensionNoteStore {
  return {
    id: BUILT_IN_NOTE_STORE_ID,
    async load(target) {
      let text: string;
      try {
        text = await readFile(savedReviewNotesPath(directory, target), "utf8");
      } catch (error) {
        if (isMissing(error)) return [];
        throw error;
      }
      const saved = JSON.parse(text) as Partial<SavedReviewNotesFile>;
      if (saved.version !== NOTE_FILE_VERSION || !Array.isArray(saved.records)) {
        throw new Error(`${savedReviewNotesPath(directory, target)} is not a saved review file.`);
      }
      return saved.records;
    },
    async save(target, records) {
      const path = savedReviewNotesPath(directory, target);
      // A review with no notes left keeps no file, so listings show only reviews with notes.
      if (records.length === 0) {
        await rm(path, { force: true });
        return;
      }
      const file: SavedReviewNotesFile = { version: NOTE_FILE_VERSION, target, records };
      await writePrivateJsonFile(path, file);
    },
  };
}

/** Build the bundled extension that registers the built-in store for this environment. */
export function createBuiltInNoteStoreExtension({
  env,
}: {
  env: Record<string, string | undefined>;
}): ExtensionFactory {
  return (hunk) => {
    hunk.registerNoteStore(createFileNoteStore(builtInNoteStoreDirectory(env)));
  };
}

/** One saved review as the cleanup commands report it. */
export interface SavedReviewSummary {
  key: string;
  /** Undefined when the file could not be read as a saved review. */
  target?: ExtensionReviewNoteStoreTarget;
  noteCount: number;
  /** When the review's notes last changed: the file's modification time. */
  lastChange: Date;
}

/** Saved-review and leftover temporary file names in the store directory. */
async function storeEntries(directory: string) {
  try {
    return await readdir(directory);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/** Every saved review, most recently changed first. */
export async function listSavedReviews(directory: string): Promise<SavedReviewSummary[]> {
  const summaries: SavedReviewSummary[] = [];
  for (const name of await storeEntries(directory)) {
    if (!name.endsWith(".json")) continue;
    const path = join(directory, name);
    const { mtime } = await stat(path);
    let saved: Partial<SavedReviewNotesFile> = {};
    try {
      saved = JSON.parse(await readFile(path, "utf8")) as Partial<SavedReviewNotesFile>;
    } catch {
      // Listed anyway, so an unreadable file can still be found and cleared.
    }
    summaries.push({
      key: name.slice(0, -".json".length),
      ...(saved.target ? { target: saved.target } : {}),
      noteCount: Array.isArray(saved.records) ? saved.records.length : 0,
      lastChange: mtime,
    });
  }
  return summaries.sort((left, right) => right.lastChange.getTime() - left.lastChange.getTime());
}

/** Remove one review's saved notes; reports whether there were any. */
export async function removeSavedReview(directory: string, key: string) {
  const path = savedReviewNotesPath(directory, { key });
  try {
    await stat(path);
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
  await rm(path, { force: true });
  return true;
}

/**
 * Remove saved reviews, and leftover temporary files from interrupted saves, last changed
 * before `cutoff`; every one when no cutoff is given. Returns the removed reviews' keys.
 */
export async function removeSavedReviewsChangedBefore(directory: string, cutoff?: Date) {
  const removed: string[] = [];
  for (const name of await storeEntries(directory)) {
    const isReview = name.endsWith(".json");
    if (!isReview && !name.endsWith(".tmp")) continue;
    const path = join(directory, name);
    if (cutoff && (await stat(path)).mtime >= cutoff) continue;
    await rm(path, { force: true });
    if (isReview) removed.push(name.slice(0, -".json".length));
  }
  return removed;
}

/**
 * Whether a reviewed commit is gone from its repository: resolves `true` when it is, `false`
 * while it exists, and `undefined` when that cannot be told, in which case nothing is pruned.
 * The host answers it through the repository's VCS provider; this module never runs a VCS.
 */
export type IsCommitGone = (repoRoot: string, revision: string) => Promise<boolean | undefined>;

/** An `IsCommitGone` answerer that holds VCS reads open until it is closed. */
export interface CommitCheck {
  isCommitGone: IsCommitGone;
  /** Stop every VCS read the check started. */
  close(): Promise<void>;
}

/** What pruning by existence needs to know about the launch it runs in. */
export interface GoneReviewPruneOptions {
  /** Decides commit and comparison reviews; without it, only directories and files are checked. */
  isCommitGone?: IsCommitGone;
  /** A review never pruned, such as the one about to be restored. */
  keepKey?: string;
}

/** Whether a path exists. */
async function exists(path: string) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The commit whose existence decides whether one review still has a subject: the commit a
 * `show` review resolved, or the newer end of a resolved comparison. A review named only by
 * the text the user typed, such as `HEAD`, has none and is never checked.
 */
function reviewedCommit(target: ExtensionReviewNoteStoreTarget) {
  if (target.operation === "show" && target.review?.kind === "commit") {
    return target.review.revision;
  }
  if (target.operation === "vcs" && target.review?.kind === "comparison") {
    return target.review.head;
  }
  return undefined;
}

/** Whether what one saved review was about no longer exists. Unknown counts as existing. */
async function isReviewSubjectGone(
  target: ExtensionReviewNoteStoreTarget,
  isCommitGone: IsCommitGone | undefined,
) {
  if (target.repoRoot !== undefined && !(await exists(target.repoRoot))) return true;
  if (
    target.operation === "patch" ||
    target.operation === "diff" ||
    target.operation === "difftool"
  ) {
    const files = target.spec.slice(0, target.operation === "patch" ? 1 : 2);
    for (const file of files) if (!(await exists(file))) return true;
    return false;
  }
  const commit = reviewedCommit(target);
  if (!commit || !target.repoRoot || !isCommitGone) return false;
  return (await isCommitGone(target.repoRoot, commit)) === true;
}

/**
 * Remove saved reviews whose subject is gone: the worktree or clone directory was removed,
 * the patch or compared files were deleted, or `isCommitGone` says the reviewed commit is gone.
 * Anything whose existence cannot be decided is kept. Returns the removed reviews' keys.
 */
export async function removeGoneSavedReviews(
  directory: string,
  { isCommitGone, keepKey }: GoneReviewPruneOptions,
) {
  const removed: string[] = [];
  for (const review of await listSavedReviews(directory)) {
    if (review.key === keepKey || !review.target) continue;
    if (!(await isReviewSubjectGone(review.target, isCommitGone))) continue;
    if (await removeSavedReview(directory, review.key)) removed.push(review.key);
  }
  return removed.sort();
}

/** Format version of the archived-notes file. */
const ARCHIVE_FILE_VERSION = 1;

/** One archived stale note, with its saved record, source review, and attributed commit. */
export interface ArchivedReviewNote {
  readonly record: ExtensionStoredReviewNoteRecord;
  /** ISO 8601 timestamp when the note was archived. */
  readonly archivedAt: string;
  /** Review target the note came from when archived. */
  readonly sourceTarget: ExtensionReviewNoteStoreTarget;
  /** Commit the note belongs to, when one could be resolved from the review or VCS history. */
  readonly commit?: ExtensionReviewNoteRevision;
}

/** Contents of `<notes-dir>/archive/notes.json`. */
export interface ArchivedNotesFile {
  readonly version: typeof ARCHIVE_FILE_VERSION;
  readonly entries: readonly ArchivedReviewNote[];
}

/** Filters accepted when listing archived notes. */
export interface ArchiveListFilter {
  /** Match notes written on this repository-relative file path. */
  file?: string;
  /** Match notes whose attributed commit revisionId or logicalId starts with this prefix. */
  commit?: string;
}

/**
 * Path of the built-in archive file. Lives under an `archive/` subdirectory so saved-review
 * listing, clearing, and pruning — which inspect only top-level `.json` files — never touch it.
 */
export function archiveFilePath(directory: string) {
  return join(directory, "archive", "notes.json");
}

/** Normalize a repository-relative path for filter comparison. */
function normalizeArchiveFilterPath(path: string) {
  return path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
}

/** Read all archived entries from disk; returns an empty list when no archive file exists yet. */
async function readArchiveEntries(directory: string): Promise<ArchivedReviewNote[]> {
  const path = archiveFilePath(directory);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const parsed = JSON.parse(text) as Partial<ArchivedNotesFile>;
  if (parsed.version !== ARCHIVE_FILE_VERSION || !Array.isArray(parsed.entries)) {
    throw new Error(`${path} is not a saved note archive file.`);
  }
  return [...parsed.entries];
}

/**
 * Append archived notes atomically to the built-in archive file.
 *
 * Deduplicates by `record.note.id`, replacing an earlier entry with the same id so a retried
 * archive write never creates duplicates.
 */
export async function appendArchivedNotes(
  directory: string,
  entries: readonly ArchivedReviewNote[],
): Promise<void> {
  if (entries.length === 0) return;
  const existing = await readArchiveEntries(directory);
  const byId = new Map<string, ArchivedReviewNote>(
    existing.map((entry) => [entry.record.note.id, entry] as const),
  );
  for (const entry of entries) byId.set(entry.record.note.id, entry);
  const file: ArchivedNotesFile = {
    version: ARCHIVE_FILE_VERSION,
    entries: [...byId.values()],
  };
  await writePrivateJsonFile(archiveFilePath(directory), file);
}

/** List archived notes, newest archived first, optionally filtered by file or commit prefix. */
export async function listArchivedNotes(
  directory: string,
  filter: ArchiveListFilter = {},
): Promise<ArchivedReviewNote[]> {
  const entries = await readArchiveEntries(directory);
  const fileFilter = filter.file ? normalizeArchiveFilterPath(filter.file) : undefined;
  const commitFilter = filter.commit ? filter.commit.trim().toLowerCase() : undefined;

  return entries
    .filter((entry) => {
      if (fileFilter && normalizeArchiveFilterPath(entry.record.filePath) !== fileFilter) {
        return false;
      }
      if (commitFilter) {
        const rev = entry.commit?.revisionId.toLowerCase();
        const logical = entry.commit?.logicalId?.toLowerCase();
        if (!rev?.startsWith(commitFilter) && !logical?.startsWith(commitFilter)) return false;
      }
      return true;
    })
    .sort((left, right) => right.archivedAt.localeCompare(left.archivedAt));
}

/**
 * Host-attached archive capabilities for one active built-in note store instance.
 *
 * Prepared and committed in two steps so the command can verify the review has not reloaded
 * during async VCS commit resolution before anything is written to disk.
 */
export interface BuiltInNoteArchiver {
  /** Resolve commits and assemble archive entries for the given stale note ids. */
  prepareArchive(noteIds: readonly string[]): Promise<readonly ArchivedReviewNote[]>;
  /** Persist the prepared entries atomically to the built-in archive file. */
  commitArchive(entries: readonly ArchivedReviewNote[]): Promise<void>;
}

/** Internal host-to-bundled-extension handoff keyed by the active built-in store instance. */
const builtInArchivers = new WeakMap<ExtensionNoteStore, BuiltInNoteArchiver>();

/** Attach a host archiver to one built-in store instance; returns a cleanup that detaches it. */
export function attachBuiltInNoteArchiver(
  store: ExtensionNoteStore,
  archiver: BuiltInNoteArchiver,
): () => void {
  builtInArchivers.set(store, archiver);
  return () => {
    if (builtInArchivers.get(store) === archiver) builtInArchivers.delete(store);
  };
}

/** Return the active host archiver for one built-in store instance, if saving is on with it. */
export function getBuiltInNoteArchiver(store: ExtensionNoteStore): BuiltInNoteArchiver | undefined {
  return builtInArchivers.get(store);
}

/**
 * List archived notes belonging to `repoRoot` (matched canonically) that carry a commit.
 * Callers check this before walking VCS history so a repository with no archived notes pays zero
 * VCS cost on commit or range reviews.
 */
export async function listArchivedNotesForRepo(
  directory: string,
  repoRoot: string,
): Promise<ArchivedReviewNote[]> {
  const canonicalRoot = resolveCanonicalPath(repoRoot);
  const entries = await readArchiveEntries(directory);
  return entries.filter(
    (entry) =>
      entry.commit !== undefined &&
      entry.sourceTarget.repoRoot !== undefined &&
      resolveCanonicalPath(entry.sourceTarget.repoRoot) === canonicalRoot,
  );
}

/** Keep archived entries whose attributed commit matches any covered revision by id or logicalId. */
export function filterArchivedNotesByCommits(
  entries: readonly ArchivedReviewNote[],
  covered: readonly ExtensionReviewNoteRevision[],
): ArchivedReviewNote[] {
  if (entries.length === 0 || covered.length === 0) return [];
  const revisionIds = new Set(covered.map((commit) => commit.revisionId));
  const logicalIds = new Set(
    covered.flatMap((commit) => (commit.logicalId !== undefined ? [commit.logicalId] : [])),
  );
  return entries.filter(
    (entry) =>
      entry.commit !== undefined &&
      (revisionIds.has(entry.commit.revisionId) ||
        (entry.commit.logicalId !== undefined && logicalIds.has(entry.commit.logicalId))),
  );
}
