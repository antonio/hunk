---
"hunkdiff": minor
---

Expose `viewed` on `ExtensionReviewSnapshotFile`, `ctx.review.snapshot()` and `ctx.review.setFileViewed(fileKey, viewed)` on command and lifecycle review contexts, and the `file_viewed_changed` lifecycle event (with `origin: "user" | "extension"`) so standalone extensions can synchronize viewed state with external services such as GitHub.
