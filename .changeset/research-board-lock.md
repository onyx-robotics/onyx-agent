---
"@onyx-robotics/agent": patch
---

`onyx research track open`, `track set` and `propose` run at once (as Codex runs a var-op's commands) no longer lose each other's changes to the board: each changes the board as it is after its API call, under a lock on `board.json`. A run directory's files are written through a temp file of each writer's own.
