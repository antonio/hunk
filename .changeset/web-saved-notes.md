---
"hunkdiff": minor
---

Headless browser reviews (`hunk <review> --web`) now share Hunk's note-store session controller with the terminal UI: when saving notes is enabled (`save_notes = true` or `--save-notes`), browser reviews save and restore notes across restarts, prune gone saved reviews at launch, and load matching archived notes on commit and range reviews.
