---
"hunkdiff": minor
---

With saved notes enabled, **Agent → Archive stale notes…** archives every stale note of the current review (with the commit it belongs to, resolved through the repository's VCS provider in Git and Jujutsu) and removes it from the open view instead of deleting it. `hunk notes archive [--file <path>] [--commit <rev>] [--json]` lists and filters archived notes. Extension commands can also declare an optional `isEnabled()` predicate.
