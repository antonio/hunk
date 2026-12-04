---
"hunkdiff": minor
---

When opening a commit (`hunk show <rev>`) or commit-range review with saved notes enabled, Hunk automatically loads archived stale notes whose commit is covered by that review (matching by commit hash or Jujutsu change ID through the repository's VCS provider) and places them by their line text.
