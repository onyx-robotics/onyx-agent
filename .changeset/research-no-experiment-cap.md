---
"@onyx-robotics/agent": minor
---

A worker runs as many experiments as its hypothesis needs: `experimentsPerTask` is gone. A worker stops when its hypothesis is answered, or when the run's time is up. A config that still sets `experimentsPerTask` loads as before, and the key is ignored.
