---
"hunkdiff": minor
---

Add terminal viewed-file folding: press `V` (`hunk.review.toggleFileViewed`, also under File → Toggle file viewed) or click `Viewed` in a file header to fold/unfold the file and show a viewed check in the files sidebar, sharing `viewedFiles` state with browser reviews and `hunk resume`.

`V` is now a built-in key, so an extension command that binds `V` has that chord refused at load unless `hunk.review.toggleFileViewed` is remapped in `[keybindings]`.
