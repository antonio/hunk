/**
 * Answers whether the commit a saved review was about still exists, through the VCS provider
 * Hunk selects for that review's repository.
 *
 * Saved-note pruning (`hunk notes prune`, and the background pass when a review opens with
 * saving on) asks this for commit and comparison reviews. A commit still exists while the
 * provider's history of every branch, tag, bookmark, and head (`history.open({ all: true })`)
 * contains it, so the answer means the same thing for Git, Jujutsu, and any provider with a
 * history capability. Hunk never spawns a VCS itself here: the provider owns traversal.
 *
 * One check reads each repository's history at most once, lazily and incrementally: a commit
 * already seen answers at once, and a commit not seen yet reads further pages of the same
 * cursor. A scan stops at `COMMIT_SCAN_LIMIT` commits. When the provider cannot answer — no
 * provider recognizes the directory, it detects a different repository root, it has no history
 * capability, a read fails, or the scan limit is reached first — the answer is `undefined`, and
 * callers keep the review.
 */
import { parsePatchFiles } from "@pierre/diffs";
import type { ReloadContext } from "../core/bootstrap";
import { normalizeDiffMetadataPaths } from "../core/changeset/diffPaths";
import type { ReviewNoteRevision } from "../core/review/noteRecords";
import { resolveCanonicalPath } from "../core/run/paths";
import { detectVcs } from "../core/vcs";
import type { VcsAdapter, VcsCatalog, VcsHistorySource } from "../core/vcs/types";
import type {
  ExtensionReviewNoteStoreTarget,
  ExtensionStoredReviewNoteRecord,
  ExtensionVcsHistoryCommit,
} from "../extension-api/types";
import type { CommitCheck } from "../extensions/default/core/notes";

/**
 * Most commits one check reads from one repository's history. A reviewed commit is usually
 * recent, so it is found long before this; only a commit that is really gone reads the whole
 * history, and a history longer than this leaves the answer unknown rather than costing an
 * unbounded background scan on every launch.
 */
export const COMMIT_SCAN_LIMIT = 10_000;

/** Commits read per page; the largest page the bundled providers return. */
const HISTORY_PAGE_SIZE = 256;

/** Most commits scanned from head back to a note's recorded revision during archive lookup. */
const ARCHIVE_HISTORY_SCAN_LIMIT = 1_000;

/** Most candidate commits whose patch `revision-show` inspects for one archived note. */
const ARCHIVE_PATCH_CHECK_LIMIT = 100;

/** Resolve the VCS adapter Hunk selects for `repoRoot`, verifying canonical root equality. */
function resolveVcsAdapter(repoRoot: string, catalog: VcsCatalog): VcsAdapter | undefined {
  const detection = detectVcs(repoRoot, catalog);
  // A different root means the reviewed checkout is gone or nested elsewhere: not its history.
  // Roots are compared canonically, since a provider and a saved review may spell one
  // directory differently (separators, 8.3 names, symlinked ancestors).
  if (!detection || resolveCanonicalPath(detection.repoRoot) !== resolveCanonicalPath(repoRoot)) {
    return undefined;
  }
  return catalog.adapters.find((candidate) => candidate.id === detection.id);
}

/** One repository's history scan, shared by every question about that repository. */
interface RepositoryScan {
  source: VcsHistorySource;
  seen: Set<string>;
  read: number;
  done: boolean;
  failed: boolean;
  /** Serializes reads: a provider cursor allows one read at a time. */
  queue: Promise<unknown>;
}

/**
 * Create a check that asks each repository's provider, chosen from `catalog` the way a review
 * of that directory chooses it. `onlyRepoRoot` limits it to one repository; every other
 * repository's answer is unknown.
 */
export function createVcsCommitCheck(
  catalog: VcsCatalog,
  { onlyRepoRoot }: { onlyRepoRoot?: string } = {},
): CommitCheck {
  const scans = new Map<string, Promise<RepositoryScan | undefined>>();

  /** Open the history of every branch, tag, and head in one repository, if its provider can. */
  const openScan = async (repoRoot: string): Promise<RepositoryScan | undefined> => {
    const adapter = resolveVcsAdapter(repoRoot, catalog);
    if (!adapter?.history) return undefined;
    try {
      const source = await adapter.history.open({ all: true }, { cwd: repoRoot });
      return {
        source,
        seen: new Set(),
        read: 0,
        done: false,
        failed: false,
        queue: Promise.resolve(),
      };
    } catch {
      return undefined;
    }
  };

  /** Read pages until the commit is seen, the history ends, or the scan stops. */
  const answer = async (scan: RepositoryScan, revision: string) => {
    while (
      !scan.seen.has(revision) &&
      !scan.done &&
      !scan.failed &&
      scan.read < COMMIT_SCAN_LIMIT
    ) {
      try {
        const page = await scan.source.read({
          limit: Math.min(HISTORY_PAGE_SIZE, COMMIT_SCAN_LIMIT - scan.read),
        });
        for (const commit of page.commits) scan.seen.add(commit.revisionId);
        scan.read += page.commits.length;
        scan.done = page.done;
      } catch {
        scan.failed = true;
      }
    }
    if (scan.seen.has(revision)) return false;
    return scan.done ? true : undefined;
  };

  return {
    async isCommitGone(repoRoot, revision) {
      if (onlyRepoRoot !== undefined && repoRoot !== onlyRepoRoot) return undefined;
      let opened = scans.get(repoRoot);
      if (!opened) {
        opened = openScan(repoRoot);
        scans.set(repoRoot, opened);
      }
      const scan = await opened;
      if (!scan) return undefined;
      const result = scan.queue.then(() => answer(scan, revision));
      scan.queue = result.catch(() => undefined);
      return await result;
    },
    async close() {
      const opened = await Promise.all(scans.values());
      scans.clear();
      await Promise.all(opened.map((scan) => scan?.source.close().catch(() => undefined)));
    },
  };
}

/**
 * The check a review session runs when it opens: only the repository it opened, through the
 * catalog that loaded it, so a launch never scans other repositories' histories. Undefined when
 * the review has no repository.
 */
export function openSessionCommitCheck({
  repoRoot,
  vcsCatalog,
}: Pick<ReloadContext, "repoRoot" | "vcsCatalog">): CommitCheck | undefined {
  return repoRoot !== undefined && vcsCatalog
    ? createVcsCommitCheck(vcsCatalog, { onlyRepoRoot: repoRoot })
    : undefined;
}

/** Convert one VCS history commit to the compact revision record stored on saved/archived notes. */
function toNoteRevision(
  commit: Pick<ExtensionVcsHistoryCommit, "revisionId" | "logicalId">,
): ReviewNoteRevision {
  return {
    revisionId: commit.revisionId,
    ...(commit.logicalId !== undefined ? { logicalId: commit.logicalId } : {}),
  };
}

/** Read one commit from `adapter.history` (head when `revision` is omitted). */
async function readSingleCommit(
  adapter: VcsAdapter,
  repoRoot: string,
  revision?: string,
): Promise<ExtensionVcsHistoryCommit | undefined> {
  if (!adapter.history) return undefined;
  let source: VcsHistorySource | undefined;
  try {
    source = await adapter.history.open(
      { maxCount: 1, ...(revision !== undefined ? { revision } : {}) },
      { cwd: repoRoot },
    );
    const page = await source.read({ limit: 1 });
    return page.commits[0];
  } catch {
    return undefined;
  } finally {
    await source?.close().catch(() => undefined);
  }
}

/**
 * Read the current head revision of a review session's repository through its VCS provider,
 * including `logicalId` (such as a Jujutsu change id) when the provider supplies one.
 */
export async function readSessionHeadRevision({
  repoRoot,
  vcsCatalog,
}: Pick<ReloadContext, "repoRoot" | "vcsCatalog">): Promise<ReviewNoteRevision | undefined> {
  if (!repoRoot || !vcsCatalog) return undefined;
  const adapter = resolveVcsAdapter(repoRoot, vcsCatalog);
  if (!adapter) return undefined;
  const head = await readSingleCommit(adapter, repoRoot);
  return head ? toNoteRevision(head) : undefined;
}

/** Strip trailing CR/LF from a parsed diff line. */
function stripLineEnding(line: string) {
  return line.replace(/\r?\n$/, "");
}

/** Whether `wanted` appears contiguously in `lines` with at least one changed line in the match. */
function containsChangedSequence(
  lines: readonly { text: string; changed: boolean }[],
  wanted: readonly string[],
) {
  if (wanted.length === 0 || lines.length < wanted.length) return false;
  for (let start = 0; start <= lines.length - wanted.length; start += 1) {
    let matched = true;
    let hasChanged = false;
    for (let offset = 0; offset < wanted.length; offset += 1) {
      const entry = lines[start + offset]!;
      if (entry.text !== wanted[offset]) {
        matched = false;
        break;
      }
      if (entry.changed) hasChanged = true;
    }
    if (matched && hasChanged) return true;
  }
  return false;
}

/**
 * Whether one commit's patch introduces a note's anchored lines in `filePath`: added lines for
 * new-side anchors, or deleted lines for old-side anchors when no new-side text was recorded.
 */
export function patchMatchesNoteLines(
  patchText: string,
  filePath: string,
  anchorText: ExtensionStoredReviewNoteRecord["anchorText"],
): boolean {
  const side: "new" | "old" | undefined =
    anchorText?.new && anchorText.new.length > 0
      ? "new"
      : anchorText?.old && anchorText.old.length > 0
        ? "old"
        : undefined;
  if (!side || !patchText.trim()) return false;
  const wanted = (side === "new" ? anchorText!.new! : anchorText!.old!).map(stripLineEnding);

  let parsedPatches: ReturnType<typeof parsePatchFiles>;
  try {
    parsedPatches = parsePatchFiles(patchText, "patch", true);
  } catch {
    return false;
  }

  for (const patch of parsedPatches) {
    for (const rawFile of patch.files) {
      const file = normalizeDiffMetadataPaths(rawFile);
      if (file.name !== filePath && file.prevName !== filePath) continue;
      const sideLines = side === "new" ? file.additionLines : file.deletionLines;
      for (const hunk of file.hunks) {
        const lines: Array<{ text: string; changed: boolean }> = [];
        for (const block of hunk.hunkContent) {
          const count =
            block.type === "context"
              ? block.lines
              : side === "new"
                ? block.additions
                : block.deletions;
          const index = side === "new" ? block.additionLineIndex : block.deletionLineIndex;
          const changed = block.type === "change";
          for (let offset = 0; offset < count; offset += 1) {
            const raw = sideLines[index + offset];
            if (raw !== undefined) lines.push({ text: stripLineEnding(raw), changed });
          }
        }
        if (containsChangedSequence(lines, wanted)) return true;
      }
    }
  }
  return false;
}

/** Whether a history commit matches the revision recorded when a note was first saved. */
function matchesRecordedRevision(commit: ExtensionVcsHistoryCommit, recorded: ReviewNoteRevision) {
  return (
    commit.revisionId === recorded.revisionId ||
    (recorded.logicalId !== undefined && commit.logicalId === recorded.logicalId)
  );
}

/**
 * Walk `adapter.history` from the current head back to `recorded` (inclusive, matching either
 * `revisionId` or `logicalId`), returning candidate commits oldest-first. Returns empty when
 * `recorded` is not reachable from the current head within `ARCHIVE_HISTORY_SCAN_LIMIT`.
 */
async function collectCommitsSinceRecorded(
  adapter: VcsAdapter,
  repoRoot: string,
  recorded: ReviewNoteRevision,
): Promise<ExtensionVcsHistoryCommit[]> {
  if (!adapter.history) return [];
  let source: VcsHistorySource | undefined;
  const visited: ExtensionVcsHistoryCommit[] = [];
  const frontier = new Set<string>();
  let isFirst = true;
  let read = 0;

  try {
    source = await adapter.history.open({}, { cwd: repoRoot });
    while (read < ARCHIVE_HISTORY_SCAN_LIMIT) {
      const page = await source.read({
        limit: Math.min(HISTORY_PAGE_SIZE, ARCHIVE_HISTORY_SCAN_LIMIT - read),
      });
      for (const commit of page.commits) {
        read += 1;
        const active = isFirst || frontier.delete(commit.revisionId);
        isFirst = false;
        if (!active) continue;
        visited.push(commit);
        if (!matchesRecordedRevision(commit, recorded)) {
          for (const parent of commit.parentRevisionIds) frontier.add(parent);
        }
        if (frontier.size === 0) break;
      }
      if (page.done || frontier.size === 0) break;
    }
  } catch {
    return [];
  } finally {
    await source?.close().catch(() => undefined);
  }

  // Keep only commits on a path from head down to the recorded revision (inclusive), excluding
  // unrelated branches merged in from before `recorded`.
  const valid = new Set<string>();
  for (let index = visited.length - 1; index >= 0; index -= 1) {
    const commit = visited[index]!;
    if (
      matchesRecordedRevision(commit, recorded) ||
      commit.parentRevisionIds.some((parent) => valid.has(parent))
    ) {
      valid.add(commit.revisionId);
    }
  }
  return [...visited].reverse().filter((commit) => valid.has(commit.revisionId));
}

/** Collect revision ids from head that touched `filePath`, to narrow large commit ranges. */
async function readCommitIdsTouchingFile(
  adapter: VcsAdapter,
  repoRoot: string,
  filePath: string,
): Promise<Set<string> | undefined> {
  if (!adapter.history) return undefined;
  let source: VcsHistorySource | undefined;
  const ids = new Set<string>();
  let read = 0;
  try {
    source = await adapter.history.open({ pathspecs: [filePath] }, { cwd: repoRoot });
    while (read < ARCHIVE_HISTORY_SCAN_LIMIT) {
      const page = await source.read({
        limit: Math.min(HISTORY_PAGE_SIZE, ARCHIVE_HISTORY_SCAN_LIMIT - read),
      });
      for (const commit of page.commits) ids.add(commit.revisionId);
      read += page.commits.length;
      if (page.done) break;
    }
    return ids;
  } catch {
    return undefined;
  } finally {
    await source?.close().catch(() => undefined);
  }
}

/**
 * Build a commit resolver for archiving one batch of stale notes in a session, caching history
 * walks and `revision-show` patches across notes in the same batch.
 */
export function createArchivedNoteCommitResolver(
  context: Pick<ReloadContext, "repoRoot" | "vcsCatalog">,
): (
  target: ExtensionReviewNoteStoreTarget,
  record: ExtensionStoredReviewNoteRecord,
) => Promise<ReviewNoteRevision | undefined> {
  const adapter =
    context.repoRoot && context.vcsCatalog
      ? resolveVcsAdapter(context.repoRoot, context.vcsCatalog)
      : undefined;
  const repoRoot = context.repoRoot;
  const singleCommitCache = new Map<string, Promise<ReviewNoteRevision>>();
  const rangeCache = new Map<string, Promise<ExtensionVcsHistoryCommit[]>>();
  const fileCommitsCache = new Map<string, Promise<Set<string> | undefined>>();
  const patchCache = new Map<string, Promise<string | undefined>>();

  const enrichRevision = (revision: string) => {
    let cached = singleCommitCache.get(revision);
    if (!cached) {
      cached = (async () => {
        if (!adapter || !repoRoot) return { revisionId: revision };
        const commit = await readSingleCommit(adapter, repoRoot, revision);
        return commit ? toNoteRevision(commit) : { revisionId: revision };
      })();
      singleCommitCache.set(revision, cached);
    }
    return cached;
  };

  const loadPatch = (revisionId: string, filePath: string) => {
    const key = `${revisionId}\0${filePath}`;
    let cached = patchCache.get(key);
    if (!cached) {
      cached = (async () => {
        const show = adapter?.operations["revision-show"];
        if (!show || !repoRoot) return undefined;
        try {
          const result = await show.load(
            { kind: "show", ref: revisionId, pathspecs: [filePath], options: {} },
            { cwd: repoRoot },
          );
          return result.patchText;
        } catch {
          return undefined;
        }
      })();
      patchCache.set(key, cached);
    }
    return cached;
  };

  return async (target, record) => {
    if (target.operation === "show" && target.review?.kind === "commit") {
      return await enrichRevision(target.review.revision);
    }
    if (target.operation === "vcs" && target.review?.kind === "comparison") {
      return await enrichRevision(target.review.head);
    }
    if (
      target.operation !== "vcs" ||
      !adapter?.history ||
      !adapter.operations["revision-show"] ||
      !repoRoot ||
      !record.recordedRevision ||
      (!record.anchorText?.new?.length && !record.anchorText?.old?.length)
    ) {
      return undefined;
    }

    const revKey = `${record.recordedRevision.revisionId}\0${record.recordedRevision.logicalId ?? ""}`;
    let rangePromise = rangeCache.get(revKey);
    if (!rangePromise) {
      rangePromise = collectCommitsSinceRecorded(adapter, repoRoot, record.recordedRevision);
      rangeCache.set(revKey, rangePromise);
    }
    let candidates = await rangePromise;
    if (candidates.length === 0) return undefined;

    if (candidates.length > 3) {
      let touchingPromise = fileCommitsCache.get(record.filePath);
      if (!touchingPromise) {
        touchingPromise = readCommitIdsTouchingFile(adapter, repoRoot, record.filePath);
        fileCommitsCache.set(record.filePath, touchingPromise);
      }
      const touching = await touchingPromise;
      if (touching) candidates = candidates.filter((commit) => touching.has(commit.revisionId));
    }

    for (const candidate of candidates.slice(0, ARCHIVE_PATCH_CHECK_LIMIT)) {
      const patchText = await loadPatch(candidate.revisionId, record.filePath);
      if (patchText && patchMatchesNoteLines(patchText, record.filePath, record.anchorText)) {
        return toNoteRevision(candidate);
      }
    }
    return undefined;
  };
}

/** Collect revision ids reachable from `revision` (inclusive), bounded by `ARCHIVE_HISTORY_SCAN_LIMIT`. */
async function collectAncestorIds(
  adapter: VcsAdapter,
  repoRoot: string,
  revision: string,
): Promise<Set<string>> {
  const ids = new Set<string>([revision]);
  if (!adapter.history) return ids;
  let source: VcsHistorySource | undefined;
  let read = 0;
  try {
    source = await adapter.history.open({ revision }, { cwd: repoRoot });
    while (read < ARCHIVE_HISTORY_SCAN_LIMIT) {
      const page = await source.read({
        limit: Math.min(HISTORY_PAGE_SIZE, ARCHIVE_HISTORY_SCAN_LIMIT - read),
      });
      for (const commit of page.commits) ids.add(commit.revisionId);
      read += page.commits.length;
      if (page.done) break;
    }
  } catch {
    // Keep whatever ids were collected so far.
  } finally {
    await source?.close().catch(() => undefined);
  }
  return ids;
}

/**
 * List the commits covered by a single-commit (`show`) or comparison (`base..head`) review
 * through the repository's VCS provider, carrying `logicalId` when supplied. Returns an empty
 * array for working-tree, patch, or non-history reviews.
 */
export async function readReviewCoveredRevisions(
  target: ExtensionReviewNoteStoreTarget,
  context: Pick<ReloadContext, "repoRoot" | "vcsCatalog">,
): Promise<readonly ReviewNoteRevision[]> {
  const repoRoot = context.repoRoot ?? target.repoRoot;
  const adapter =
    repoRoot && context.vcsCatalog ? resolveVcsAdapter(repoRoot, context.vcsCatalog) : undefined;

  if (target.operation === "show" && target.review?.kind === "commit") {
    const commit =
      adapter && repoRoot
        ? await readSingleCommit(adapter, repoRoot, target.review.revision)
        : undefined;
    return [commit ? toNoteRevision(commit) : { revisionId: target.review.revision }];
  }

  if (target.operation !== "vcs" || target.review?.kind !== "comparison") return [];
  const { base, head } = target.review;
  if (!adapter?.history || !repoRoot) return [{ revisionId: head }];

  let source: VcsHistorySource | undefined;
  const visited: ExtensionVcsHistoryCommit[] = [];
  const frontier = new Set<string>();
  let isFirst = true;
  let sawBase = false;
  let read = 0;

  try {
    source = await adapter.history.open({ revision: head }, { cwd: repoRoot });
    while (read < ARCHIVE_HISTORY_SCAN_LIMIT) {
      const page = await source.read({
        limit: Math.min(HISTORY_PAGE_SIZE, ARCHIVE_HISTORY_SCAN_LIMIT - read),
      });
      for (const commit of page.commits) {
        read += 1;
        const active = isFirst || frontier.delete(commit.revisionId);
        isFirst = false;
        if (!active) continue;
        if (commit.revisionId === base) {
          sawBase = true;
          if (frontier.size === 0) break;
          continue;
        }
        visited.push(commit);
        for (const parent of commit.parentRevisionIds) {
          if (parent === base) sawBase = true;
          else frontier.add(parent);
        }
        if (frontier.size === 0) break;
      }
      if (page.done || frontier.size === 0) break;
    }
  } catch {
    return [{ revisionId: head }];
  } finally {
    await source?.close().catch(() => undefined);
  }

  if (sawBase && frontier.size === 0) {
    return visited.map(toNoteRevision);
  }

  // `base` was not reached on every path (e.g. a diverged `branchA..branchB` comparison):
  // exclude `base` and its ancestors so only commits in `(base, head]` remain.
  const excluded = await collectAncestorIds(adapter, repoRoot, base);
  return visited.filter((commit) => !excluded.has(commit.revisionId)).map(toNoteRevision);
}
