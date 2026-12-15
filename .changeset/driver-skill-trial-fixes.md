---
"@onyx-robotics/agent": patch
---

The `onyx-driver` skill puts a new driver in a default place (`onyx/<name>/` in the system's repository, else `~/onyx-drivers/<name>`) and says so instead of waiting for an answer, tells the user what it will do within seconds, and never changes the user's own files, their limits above all, without asking. It starts from what `driver new --run` writes, which now runs the command where it runs by hand on the system's own Python. The contract says `run_process` takes numbers and what `tail_text()` is for.

A driver's `reset()` now runs before and after every job at any fidelity, on a unit that holds one job at a time, and the skill has it put back every setting a job may change, not only the position. `proc.end()` sends Ctrl-C first, so a program that saves its work on Ctrl-C does; drivers no longer send signals of their own.
