---
"@onyx-robotics/agent": patch
---

`onyx research withdraw` and the deadline's cancel of queued hypotheses report what the cancel actually did: a hypothesis whose task a worker has already taken stays on the board and runs, and `withdraw` says so rather than "withdrawn". With the platform's fix, a run's key cancels its run's tasks whichever agent authored them, so the cancel is no longer a silent no-op.
