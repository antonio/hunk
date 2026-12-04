import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import {
  createTestGitRepository,
  createTestJjRepository,
  hasTestJj,
  type TestRepository,
} from "../../../../test/helpers/vcs-repositories";
import { createVcsCatalog } from "../core/vcs";
import type { VcsAdapter } from "../core/vcs/types";
import type {
  ExtensionReviewNoteStoreTarget,
  ExtensionStoredReviewNoteRecord,
} from "../extension-api/types";
import {
  createFileNoteStore,
  listSavedReviews,
  removeGoneSavedReviews,
} from "../extensions/default/core/notes";
import {
  COMMIT_SCAN_LIMIT,
  createArchivedNoteCommitResolver,
  createVcsCommitCheck,
  openSessionCommitCheck,
  patchMatchesNoteLines,
  readReviewCoveredRevisions,
  readSessionHeadRevision,
} from "./savedNoteCommits";
import { getBundledVcsCatalog } from "./vcsCatalog";

// Expected values come from Antonio's pruning rule (task note "Embed Hunk as a panel inside Pi",
// 2026-11-19, and the 2026-11-24 decision to ask Hunk's VCS interface): a saved commit review is
// pruned once its commit is gone from the repository's history — no branch, tag, bookmark, or
// head reaches it — and kept while it is reachable or when the provider cannot tell. The same
// rule holds for Git and Jujutsu because the answer comes from each provider's history.

// jj is an external CLI: CI installs it, so these run there; a machine without it skips them.
const jjTest = hasTestJj ? test : test.skip;

/** Temporary directories this file created, removed after each test. */
const createdTestDirectories: string[] = [];

afterEach(() => {
  for (const path of createdTestDirectories.splice(0))
    rmSync(path, { recursive: true, force: true });
});

/** Remember a repository's temporary parent directory for removal after the test. */
function trackTestRepository<Repository extends TestRepository>(repo: Repository) {
  createdTestDirectories.push(dirname(repo.root));
  return repo;
}

/** A fresh built-in store directory. */
function createTestNotesDirectory() {
  const root = mkdtempSync(join(tmpdir(), "hunk-commit-check-"));
  createdTestDirectories.push(root);
  return join(root, "notes");
}

/** Save one note for a resolved `hunk show <revision>` review of `repoRoot`. */
async function saveTestCommitReview(
  directory: string,
  key: string,
  repoRoot: string,
  revision: string,
) {
  const target: ExtensionReviewNoteStoreTarget = {
    key,
    operation: "show",
    spec: [revision],
    repoRoot,
    review: { kind: "commit", provider: "Test", title: "commit", revision },
  };
  await createFileNoteStore(directory).save(target, [
    {
      note: {
        id: `user:${key}`,
        source: "user",
        fileKey: "file:a",
        anchor: { intersectingHunkIndices: [0] },
        summary: "note",
        editable: true,
      },
      filePath: "a.txt",
      contentIdentity: "content:a",
    },
  ]);
}

/** Prune once with a fresh check over the bundled providers, closing it afterwards. */
async function pruneTestReviews(directory: string) {
  const check = createVcsCommitCheck(getBundledVcsCatalog());
  try {
    return await removeGoneSavedReviews(directory, { isCommitGone: check.isCommitGone });
  } finally {
    await check.close();
  }
}

/** The keys of the reviews still saved. */
async function savedTestKeys(directory: string) {
  return (await listSavedReviews(directory)).map(({ key }) => key).sort();
}

/** A Git repository whose commit `topic` exists only on branch `topic`. */
function createTestGitTopic(): TestRepository & { topic: string } {
  const repo = trackTestRepository(createTestGitRepository());
  repo.write("a.txt", "one\n");
  repo.run("add", "a.txt");
  repo.run("commit", "-qm", "main");
  repo.run("switch", "-qc", "topic");
  repo.write("a.txt", "two\n");
  repo.run("commit", "-qam", "topic");
  const topic = repo.run("rev-parse", "HEAD");
  repo.run("switch", "-q", "main");
  return { ...repo, topic };
}

describe("saved commit reviews checked through the VCS provider", () => {
  // Passes when a Git commit review is kept while a branch or HEAD reaches the commit, pruned
  // after its only branch is deleted, and kept again for a commit HEAD reaches while detached.
  test("prunes a Git commit review once its commit leaves every branch", async () => {
    const directory = createTestNotesDirectory();
    const repo = createTestGitTopic();
    await saveTestCommitReview(directory, "g1", repo.root, repo.topic);

    expect(await pruneTestReviews(directory)).toEqual([]);

    repo.run("branch", "-qD", "topic");
    expect(await pruneTestReviews(directory)).toEqual(["g1"]);

    repo.run("switch", "-q", "--detach", repo.topic);
    await saveTestCommitReview(directory, "g2", repo.root, repo.topic);
    expect(await pruneTestReviews(directory)).toEqual([]);
    expect(await savedTestKeys(directory)).toEqual(["g2"]);
  });

  // Passes when a Jujutsu commit review is kept while the commit is visible and pruned once the
  // commit is abandoned, which hides it from every head.
  jjTest("prunes a Jujutsu commit review once its commit is abandoned", async () => {
    const directory = createTestNotesDirectory();
    const repo = trackTestRepository(createTestJjRepository());
    repo.write("a.txt", "one\n");
    repo.run("commit", "-m", "first");
    repo.write("a.txt", "two\n");
    repo.run("commit", "-m", "second");
    const second = repo.run("log", "--no-graph", "-r", "@-", "-T", "commit_id");
    await saveTestCommitReview(directory, "j1", repo.root, second);

    expect(await pruneTestReviews(directory)).toEqual([]);

    repo.run("abandon", second);
    expect(await pruneTestReviews(directory)).toEqual(["j1"]);
    expect(await savedTestKeys(directory)).toEqual([]);
  });

  // Passes when a commit is kept, not pruned, once the scan reaches COMMIT_SCAN_LIMIT commits
  // without seeing it and the history has not ended: the provider's answer is then unknown. The
  // provider is a stand-in whose history runs a page past the limit without the commit, so only
  // the bound stops the scan before it would call the commit gone.
  test("keeps a review when the history scan stops before the end", async () => {
    const directory = createTestNotesDirectory();
    const root = mkdtempSync(join(tmpdir(), "hunk-endless-history-"));
    createdTestDirectories.push(root);
    await saveTestCommitReview(directory, "e1", root, "f".repeat(40));
    let served = 0;
    const longHistory: VcsAdapter = {
      id: "long",
      name: "Long history",
      detect: (cwd) => (cwd === root ? { id: "long", repoRoot: root } : null),
      operations: {},
      history: {
        open: async () => ({
          read: async ({ limit }) => {
            const length = Math.min(limit, COMMIT_SCAN_LIMIT + 256 - served);
            const commits = Array.from({ length }, () => {
              served += 1;
              return {
                revisionId: served.toString(16).padStart(40, "0"),
                displayId: String(served),
                parentRevisionIds: [],
                subject: "commit",
                authorName: "Test",
                authoredAt: "2026-01-01T00:00:00Z",
                decorations: [],
              };
            });
            return { commits, done: served >= COMMIT_SCAN_LIMIT + 256 };
          },
          close: async () => {},
        }),
        planReview: async (commit) => ({ kind: "revision-show", revisionId: commit.revisionId }),
      },
    };
    const check = createVcsCommitCheck(createVcsCatalog([longHistory], "long"));

    expect(await removeGoneSavedReviews(directory, { isCommitGone: check.isCommitGone })).toEqual(
      [],
    );
    await check.close();
    expect(served).toBe(COMMIT_SCAN_LIMIT);
    expect(await savedTestKeys(directory)).toEqual(["e1"]);
  });

  // Passes when a saved review whose repository root is spelled differently from the provider's
  // detected root (here with a trailing separator; on Windows, Git's forward slashes) is still
  // checked and pruned once its commit is gone.
  test("checks a repository whose saved root is spelled differently", async () => {
    const directory = createTestNotesDirectory();
    const repo = createTestGitTopic();
    await saveTestCommitReview(directory, "g1", `${repo.root}${sep}`, repo.topic);
    repo.run("branch", "-qD", "topic");

    expect(await pruneTestReviews(directory)).toEqual(["g1"]);
  });

  // Passes when a provider without a history capability leaves the commit review in place.
  test("keeps a review when the provider has no history", async () => {
    const directory = createTestNotesDirectory();
    const repo = createTestGitTopic();
    await saveTestCommitReview(directory, "g1", repo.root, repo.topic);
    repo.run("branch", "-qD", "topic");
    const noHistory: VcsAdapter = {
      id: "plain",
      name: "Plain",
      detect: (cwd) => (cwd === repo.root ? { id: "plain", repoRoot: repo.root } : null),
      operations: {},
    };
    const check = createVcsCommitCheck(createVcsCatalog([noHistory], "plain"));

    expect(await removeGoneSavedReviews(directory, { isCommitGone: check.isCommitGone })).toEqual(
      [],
    );
    await check.close();
    expect(await savedTestKeys(directory)).toEqual(["g1"]);
  });

  // Passes when the check a session opens answers only for the repository it opened: a gone
  // commit of another repository stays saved until that repository's own session or
  // `hunk notes prune` checks it.
  test("a session checks only the repository it opened", async () => {
    const directory = createTestNotesDirectory();
    const repo = createTestGitTopic();
    const other = createTestGitTopic();
    await saveTestCommitReview(directory, "g1", repo.root, repo.topic);
    await saveTestCommitReview(directory, "o1", other.root, other.topic);
    repo.run("branch", "-qD", "topic");
    other.run("branch", "-qD", "topic");

    const check = openSessionCommitCheck({
      repoRoot: repo.root,
      vcsCatalog: getBundledVcsCatalog(),
    });
    expect(check).toBeDefined();
    expect(await removeGoneSavedReviews(directory, { isCommitGone: check!.isCommitGone })).toEqual([
      "g1",
    ]);
    await check!.close();
    expect(await savedTestKeys(directory)).toEqual(["o1"]);
    expect(openSessionCommitCheck({ vcsCatalog: getBundledVcsCatalog() })).toBeUndefined();
  });
});

describe("archived note commit attribution through the VCS provider", () => {
  // Expected values come from Antonio's archive design (task note, 2026-11-24 and D2,
  // 2026-11-30): commit and comparison reviews attribute to their resolved commit/head; working-tree
  // notes attribute to the oldest commit from the recorded revision (inclusive) up to current head
  // that adds the note's anchored line text; jj notes match across rewrites via logicalId;
  // uncommitted lines that never reached a commit get no commit attribution.

  function createRecord(
    filePath: string,
    anchorText: ExtensionStoredReviewNoteRecord["anchorText"],
    recordedRevision?: ExtensionStoredReviewNoteRecord["recordedRevision"],
  ): ExtensionStoredReviewNoteRecord {
    return {
      note: {
        id: "user:1",
        source: "user",
        fileKey: "file:a",
        anchor: { intersectingHunkIndices: [0] },
        summary: "stale note",
        editable: true,
      },
      filePath,
      contentIdentity: "content:a",
      ...(anchorText ? { anchorText } : {}),
      ...(recordedRevision ? { recordedRevision } : {}),
    };
  }

  // Passes when patchMatchesNoteLines matches added single/multi-line ranges and deleted lines
  // (when new-side text is absent) while ignoring unchanged context lines and other files.
  test("matches anchored line text against added or deleted lines in a patch", () => {
    const patch = [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 1111111..2222222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,3 +1,4 @@",
      " const contextLine = 0;",
      "-const removedLine = 1;",
      "+const addedOne = 1;",
      "+const addedTwo = 2;",
      " const tail = 3;",
      "",
    ].join("\n");

    expect(patchMatchesNoteLines(patch, "src/a.ts", { new: ["const addedOne = 1;"] })).toBe(true);
    expect(
      patchMatchesNoteLines(patch, "src/a.ts", {
        new: ["const addedOne = 1;", "const addedTwo = 2;"],
      }),
    ).toBe(true);
    expect(patchMatchesNoteLines(patch, "src/a.ts", { new: ["const contextLine = 0;"] })).toBe(
      false,
    );
    expect(patchMatchesNoteLines(patch, "src/other.ts", { new: ["const addedOne = 1;"] })).toBe(
      false,
    );
    expect(patchMatchesNoteLines(patch, "src/a.ts", { old: ["const removedLine = 1;"] })).toBe(
      true,
    );
    expect(patchMatchesNoteLines(patch, "src/a.ts", { old: ["const contextLine = 0;"] })).toBe(
      false,
    );
  });

  // Passes when readSessionHeadRevision returns HEAD in Git and @ with both revisionId and
  // logicalId (change id) in Jujutsu, and undefined outside a repository.
  test("reads current head revision in Git and returns undefined without a repo", async () => {
    const repo = createTestGitTopic();
    const headSha = repo.run("rev-parse", "HEAD");
    const catalog = getBundledVcsCatalog();

    expect(await readSessionHeadRevision({ repoRoot: repo.root, vcsCatalog: catalog })).toEqual({
      revisionId: headSha,
    });
    expect(await readSessionHeadRevision({ vcsCatalog: catalog })).toBeUndefined();
  });

  // Passes when readSessionHeadRevision returns both revisionId and logicalId for a jj working copy.
  jjTest("reads current head revision with logicalId in Jujutsu", async () => {
    const repo = trackTestRepository(createTestJjRepository());
    repo.write("a.txt", "one\n");
    const commitId = repo.run("log", "--no-graph", "-r", "@", "-T", "commit_id");
    const changeId = repo.run("log", "--no-graph", "-r", "@", "-T", "change_id");
    const catalog = getBundledVcsCatalog();

    expect(await readSessionHeadRevision({ repoRoot: repo.root, vcsCatalog: catalog })).toEqual({
      revisionId: commitId,
      logicalId: changeId,
    });
  });

  // Passes when commit and comparison reviews attribute directly to their resolved commit/head,
  // a Git working-tree note finds the commit that introduced its line (including the recorded
  // HEAD itself per D2), and a line that never reached a commit gets no commit attribution.
  test("resolves archived note commits in Git across show, comparison, and working tree", async () => {
    const repo = trackTestRepository(createTestGitRepository());
    repo.write("a.txt", "base\n");
    repo.run("add", "a.txt");
    repo.run("commit", "-qm", "base");
    const baseSha = repo.run("rev-parse", "HEAD");

    // Recorded when HEAD was baseSha: user commits featureSha, then later edits the line in worktree.
    repo.write("a.txt", "base\nfeature line\n");
    repo.run("commit", "-qam", "feature");
    const featureSha = repo.run("rev-parse", "HEAD");
    repo.write("a.txt", "base\nchanged again\n");

    const catalog = getBundledVcsCatalog();
    const resolve = createArchivedNoteCommitResolver({ repoRoot: repo.root, vcsCatalog: catalog });

    // Single-commit and comparison reviews attribute directly to their resolved revision/head.
    const showTarget: ExtensionReviewNoteStoreTarget = {
      key: "s1",
      operation: "show",
      spec: [featureSha],
      repoRoot: repo.root,
      review: { kind: "commit", provider: "Git", title: "feature", revision: featureSha },
    };
    expect(await resolve(showTarget, createRecord("a.txt", { new: ["feature line"] }))).toEqual({
      revisionId: featureSha,
    });

    const compareTarget: ExtensionReviewNoteStoreTarget = {
      key: "c1",
      operation: "vcs",
      spec: ["unstaged", `${baseSha}..${featureSha}`],
      repoRoot: repo.root,
      review: {
        kind: "comparison",
        provider: "Git",
        title: "range",
        base: baseSha,
        head: featureSha,
      },
    };
    expect(await resolve(compareTarget, createRecord("a.txt", { new: ["feature line"] }))).toEqual({
      revisionId: featureSha,
    });

    const worktreeTarget: ExtensionReviewNoteStoreTarget = {
      key: "w1",
      operation: "vcs",
      spec: ["unstaged", ""],
      repoRoot: repo.root,
    };
    // Working-tree note recorded at baseSha, committed in featureSha: finds featureSha.
    expect(
      await resolve(
        worktreeTarget,
        createRecord("a.txt", { new: ["feature line"] }, { revisionId: baseSha }),
      ),
    ).toEqual({ revisionId: featureSha });

    // Working-tree note on a line added by the recorded revision itself (D2 option 1): finds baseSha.
    expect(
      await resolve(
        worktreeTarget,
        createRecord("a.txt", { new: ["base"] }, { revisionId: baseSha }),
      ),
    ).toEqual({ revisionId: baseSha });

    // Working-tree note on a line that never reached any commit: returns undefined.
    expect(
      await resolve(
        worktreeTarget,
        createRecord("a.txt", { new: ["never committed"] }, { revisionId: baseSha }),
      ),
    ).toBeUndefined();

    // Patch-file review has no repository commit.
    const patchTarget: ExtensionReviewNoteStoreTarget = {
      key: "p1",
      operation: "patch",
      spec: ["/tmp/example.patch"],
    };
    expect(await resolve(patchTarget, createRecord("a.txt", { new: ["base"] }))).toBeUndefined();
  });

  // Passes when a Jujutsu working-tree note finds its commit after `jj commit` (via logicalId
  // across the commit rewrite) and after `jj new` (D2 option 1 includes the recorded revision).
  jjTest("resolves archived note commits in Jujutsu after jj commit and jj new", async () => {
    const repo = trackTestRepository(createTestJjRepository());
    repo.write("a.txt", "initial\n");
    repo.run("commit", "-m", "initial");

    // Case 1: write note on working copy @, then `jj commit`.
    repo.write("a.txt", "initial\ncommitted via jj\n");
    const beforeCommitRev = await readSessionHeadRevision({
      repoRoot: repo.root,
      vcsCatalog: getBundledVcsCatalog(),
    });
    expect(beforeCommitRev?.logicalId).toBeDefined();
    repo.run("commit", "-m", "add feature");
    const committedSha = repo.run("log", "--no-graph", "-r", "@-", "-T", "commit_id");
    const committedChange = repo.run("log", "--no-graph", "-r", "@-", "-T", "change_id");

    // Case 2: snapshot @ (as `hunk diff` does), record head, then `jj new` (no rewrite of @-).
    repo.write("a.txt", "initial\ncommitted via jj\nfinished via jj new\n");
    repo.run("status");
    const beforeNewRev = await readSessionHeadRevision({
      repoRoot: repo.root,
      vcsCatalog: getBundledVcsCatalog(),
    });
    repo.run("new", "-m", "next");
    repo.write("a.txt", "initial\ncommitted via jj\nedited later\n");
    repo.run("status");

    const catalog = getBundledVcsCatalog();
    const resolve = createArchivedNoteCommitResolver({ repoRoot: repo.root, vcsCatalog: catalog });
    const worktreeTarget: ExtensionReviewNoteStoreTarget = {
      key: "jj1",
      operation: "vcs",
      spec: ["unstaged", ""],
      repoRoot: repo.root,
    };

    expect(
      await resolve(
        worktreeTarget,
        createRecord("a.txt", { new: ["committed via jj"] }, beforeCommitRev),
      ),
    ).toEqual({ revisionId: committedSha, logicalId: committedChange });

    expect(
      await resolve(
        worktreeTarget,
        createRecord("a.txt", { new: ["finished via jj new"] }, beforeNewRev),
      ),
    ).toEqual(beforeNewRev);
  });
});

describe("review covered revisions through the VCS provider", () => {
  // Expected values come from Antonio's archive design (task note, 2026-11-24 and D3,
  // 2026-11-30): a single-commit review covers that commit (with logicalId when present), a
  // comparison covers every commit in (base, head] excluding base and its ancestors, and a
  // working-tree or patch review covers none.

  // Passes when Git `show` returns its commit, `base..head` returns every commit strictly after
  // base up to head (both linear and diverged branches), and working-tree returns empty.
  test("lists covered commits for Git show and comparison reviews", async () => {
    const repo = trackTestRepository(createTestGitRepository());
    repo.write("a.txt", "base\n");
    repo.run("add", "a.txt");
    repo.run("commit", "-qm", "base");
    const baseSha = repo.run("rev-parse", "HEAD");

    repo.run("switch", "-qc", "side");
    repo.write("side.txt", "side\n");
    repo.run("add", "side.txt");
    repo.run("commit", "-qm", "side");
    const sideSha = repo.run("rev-parse", "HEAD");

    repo.run("switch", "-q", "main");
    repo.write("a.txt", "base\none\n");
    repo.run("commit", "-qam", "one");
    const oneSha = repo.run("rev-parse", "HEAD");
    repo.write("a.txt", "base\none\ntwo\n");
    repo.run("commit", "-qam", "two");
    const twoSha = repo.run("rev-parse", "HEAD");

    const context = { repoRoot: repo.root, vcsCatalog: getBundledVcsCatalog() };

    const showTarget: ExtensionReviewNoteStoreTarget = {
      key: "s1",
      operation: "show",
      spec: [oneSha],
      repoRoot: repo.root,
      review: { kind: "commit", provider: "Git", title: "one", revision: oneSha },
    };
    expect(await readReviewCoveredRevisions(showTarget, context)).toEqual([{ revisionId: oneSha }]);

    const linearRange: ExtensionReviewNoteStoreTarget = {
      key: "r1",
      operation: "vcs",
      spec: ["unstaged", `${baseSha}..${twoSha}`],
      repoRoot: repo.root,
      review: {
        kind: "comparison",
        provider: "Git",
        title: "2 commits",
        base: baseSha,
        head: twoSha,
      },
    };
    expect(
      (await readReviewCoveredRevisions(linearRange, context)).map((c) => c.revisionId).sort(),
    ).toEqual([oneSha, twoSha].sort());

    // Diverged comparison side..two excludes baseSha and sideSha, returning only oneSha and twoSha.
    const divergedRange: ExtensionReviewNoteStoreTarget = {
      key: "r2",
      operation: "vcs",
      spec: ["unstaged", `${sideSha}..${twoSha}`],
      repoRoot: repo.root,
      review: {
        kind: "comparison",
        provider: "Git",
        title: "diverged",
        base: sideSha,
        head: twoSha,
      },
    };
    expect(
      (await readReviewCoveredRevisions(divergedRange, context)).map((c) => c.revisionId).sort(),
    ).toEqual([oneSha, twoSha].sort());

    const worktree: ExtensionReviewNoteStoreTarget = {
      key: "w1",
      operation: "vcs",
      spec: ["unstaged", ""],
      repoRoot: repo.root,
    };
    expect(await readReviewCoveredRevisions(worktree, context)).toEqual([]);
  });

  // Passes when Jujutsu `show` and comparison reviews return each covered commit with both
  // revisionId and logicalId (change id).
  jjTest(
    "lists covered commits with logicalId for Jujutsu show and comparison reviews",
    async () => {
      const repo = trackTestRepository(createTestJjRepository());
      repo.write("a.txt", "base\n");
      repo.run("commit", "-m", "base");
      const baseSha = repo.run("log", "--no-graph", "-r", "@-", "-T", "commit_id");

      repo.write("a.txt", "base\none\n");
      repo.run("commit", "-m", "one");
      const oneSha = repo.run("log", "--no-graph", "-r", "@-", "-T", "commit_id");
      const oneChange = repo.run("log", "--no-graph", "-r", "@-", "-T", "change_id");

      repo.write("a.txt", "base\none\ntwo\n");
      repo.run("commit", "-m", "two");
      const twoSha = repo.run("log", "--no-graph", "-r", "@-", "-T", "commit_id");
      const twoChange = repo.run("log", "--no-graph", "-r", "@-", "-T", "change_id");

      const context = { repoRoot: repo.root, vcsCatalog: getBundledVcsCatalog() };
      const showTarget: ExtensionReviewNoteStoreTarget = {
        key: "js1",
        operation: "show",
        spec: [oneSha],
        repoRoot: repo.root,
        review: { kind: "commit", provider: "Jujutsu", title: "one", revision: oneSha },
      };
      expect(await readReviewCoveredRevisions(showTarget, context)).toEqual([
        { revisionId: oneSha, logicalId: oneChange },
      ]);

      const rangeTarget: ExtensionReviewNoteStoreTarget = {
        key: "jr1",
        operation: "vcs",
        spec: ["unstaged", `${baseSha}..${twoSha}`],
        repoRoot: repo.root,
        review: {
          kind: "comparison",
          provider: "Jujutsu",
          title: "2 commits",
          base: baseSha,
          head: twoSha,
        },
      };
      expect(await readReviewCoveredRevisions(rangeTarget, context)).toEqual([
        { revisionId: twoSha, logicalId: twoChange },
        { revisionId: oneSha, logicalId: oneChange },
      ]);
    },
  );
});
