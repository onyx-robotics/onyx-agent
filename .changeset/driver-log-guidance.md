---
"@onyx-robotics/agent": patch
---

The `onyx-driver` skill says what reaches the log people watch on a unit: `self.log(line, level)` from any method or thread (the job's log while a job is on the unit, the unit's otherwise), what a process started with `ctx.run_process` prints, `ctx.log`, and `ctx.progress` for progress. Lines have a level: `info`, `warn` or `error`. `print()` and `logging` in a driver reach only the site's own log.
