---
"@onyx-robotics/agent": patch
---

`onyx research propose --reworks`/`--informed-by` and `insight --from`/`--informed-by`/`--rel` take the end of one of the run's own ids (a hypothesis or track on the board, an experiment), as `--track` and `withdraw` do. One that matches nothing, or several, is a usage error naming the flag, rather than a raw "unknown or inaccessible entity ref" from ingest.
